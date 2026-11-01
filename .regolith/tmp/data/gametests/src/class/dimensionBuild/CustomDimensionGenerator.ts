import { BlockPermutation, BlockVolume, system, world } from "@minecraft/server";
import { logError } from "./log";
import { Noise } from "./noise";
import type { BlockFillOptions, Dimension, Player } from "@minecraft/server";
import type {
  BiomeJson, LavaPoolJson, OresJson, ShrineJson, StarterLanding, TerrainData, TreeJson, Vec2, Vec3,
} from "./types";

// ===========================================================================
// CustomDimensionGenerator
// Data-driven generator for ANY custom dimension (terrain, caves, trees, lava, ores, plants): everything that makes
// a dimension different (blocks, biomes, structures, noise, caves) comes from the JSON data passed to the constructor.
// It knows nothing about doors, items, music, etc. — that lives in main. Dimension = Overworld * coordinateScale.
//
// HOW A CHUNK IS BUILT (one single pass, one job per chunk):
//   every block of a chunk is a PURE FUNCTION of (seed, shrines, chunk coordinates). Nothing is ever read from the
//   world and nothing depends on the neighbouring chunks, so the result is the same whatever the order, the timing or
//   the interruptions of the generation are:
//     1. height, bedrock and cave maps of the chunk are calculated (JS only, cached);
//     2. ores are calculated (cheap lattice pruning);
//     3. the chunk is written ROW BY ROW (1 block thick x 16 long, see grid.json): base, ores, caves, lava, plants and
//        cave moss of a row are written in the same step, with as few fillBlocks as possible;
//     4. the TREES are calculated with the chunk too: every chunk draws the part of each tree that lies inside it, so a
//        tree is never cut by a chunk border and nothing has to be queued, audited or rebuilt afterwards;
//     5. last of all the floor bedrock and a marker block are written. The marker proves the chunk is complete: a chunk
//        that was interrupted has no marker and is simply built again (writing the same blocks is harmless).
// ===========================================================================

export interface DimensionGeneratorOptions {
  dimensionId: string;
  /** dimension coordinates = Overworld coordinates * coordinateScale */
  coordinateScale: number;
  data: TerrainData;
}

interface CaveSphere { x: number; y: number; z: number; r: number }
interface CaveOpening { x: number; z: number; topY: number; yaw: number; seed: number; topRadius: number; bottomRadius: number; length: number }
interface CaveRavine { x: number; z: number; topY: number; yaw: number; seed: number; length: number; width: number }
interface CaveSystem {
  spheres: CaveSphere[]; openings: CaveOpening[]; ravines: CaveRavine[];
  /** bounds of the spheres (blocks) for a quick "does this system touch the chunk" test */
  x0: number; x1: number; z0: number; z1: number;
}
interface LavaSpot { x: number; z: number; seed: number; structure: string }
interface TreeSpot { x: number; z: number; seed: number; structure: string }
interface TreeCandidate { x: number; z: number; roll: number; prio: number; spacing: number }
/** A tree that passed every rule, with its blueprint (calculated once, drawn by every chunk it touches). */
/** Lava pool with everything that can be computed without reading the world. */
interface LavaInfo { spot: LavaSpot; P: LavaPoolJson; radius: number; stoneRadius: number; outerRadius: number; reach: number; poolY: number }
interface ChunkOffset { dx: number; dz: number; d: number }
interface Wanted { kx: number; kz: number; prio: number }
interface WantedList { tick: number; jobs: Wanted[]; next: number; dir: Vec2; pos: Vec2; sig: string; built: number }
interface ChunkJob { key: number; gen: Generator<void, void, void> }
/** How a chunk is cut into rows: axis (rows along X = 1 thick in Z) and the order the rows are built. */
interface RowPlan { alongX: boolean; order: number[] }

/** Cave carving of one chunk: per column the merged spans [lo, hi] (flat pairs) that are carved out. */
interface CaveMap {
  /** column touched by any carve (even above the ground) */
  touched: Uint8Array;
  /** highest y any carve reached in the column (before it is cut at the surface), NO_CAVE when none */
  maxHi: Int16Array;
  /** merged spans cut at the surface, sorted by lo */
  spans: Array<number[] | undefined>;
}

interface ChunkCtx {
  kx: number; kz: number; ox: number; oz: number;
  h: Int16Array;
  bedTop: Uint8Array; bedBits: Uint8Array;
  cave: CaveMap;
  oreRows: number[][];
  lava: LavaInfo[];
  rp: RowPlan;
  /** (column * 256 + y) -> ore id, built on demand for the cave-ceiling check */
  oreSet?: Map<number, string>;
}

export interface ShrineRecord { x: number; z: number; r: number }

/** Chunk size: rows are 1 wide and 16 long so they never cross a chunk border. */
const CH = 16;
/**
 * Second marker cell of a chunk: its block says WHICH tree layout the chunk was built with (a signature of the tree
 * JSON). A chunk built with another layout is rebuilt, so old and new trees are never mixed (half trees on chunk borders).
 */
const LAYOUT_BLOCKS = [
  "minecraft:white_concrete", "minecraft:orange_concrete", "minecraft:magenta_concrete", "minecraft:light_blue_concrete",
  "minecraft:yellow_concrete", "minecraft:lime_concrete", "minecraft:pink_concrete", "minecraft:gray_concrete",
  "minecraft:light_gray_concrete", "minecraft:cyan_concrete", "minecraft:purple_concrete", "minecraft:blue_concrete",
  "minecraft:brown_concrete", "minecraft:green_concrete", "minecraft:red_concrete", "minecraft:black_concrete",
];
/** Bump when the CODE that shapes trees changes. */
const LAYOUT_CODE_REV = 10;
/** A chunk whose trees wait for loaded neighbours is looked at again after this many ticks. */
const TREE_WAIT_TICKS = 20;
/** Written next to the chunk marker when the terrain is built but the trees are not placed yet. */
const PENDING_BLOCK = "minecraft:glass";
/** Terrain of every chunk within this many chunks of the player is built first (under the player, sides, diagonals). */
const NEAR_RING = 3;
const NO_CAVE = -32768;
const MAX_HEIGHT_CACHE = 2048;

const playerKeyOf = (p: Player): string => {
  try { return (p as unknown as { id?: string }).id ?? p.name; } catch { return "?"; }
};

const fade = (t: number): number => t * t * (3 - 2 * t);

/**
 * Merges runs of neighbouring columns of consecutive y levels into boxes (j0..j1 x y1..y2 of one block).
 * Used for the surface layers and the bedrock speckle of a row.
 */
class RectMerger {
  /** finished boxes, flat: j0, j1, y1, y2, id */
  out: number[] = [];
  private aJ0: number[] = []; private aJ1: number[] = []; private aY1: number[] = []; private aId: number[] = [];
  private cJ0: number[] = []; private cJ1: number[] = []; private cId: number[] = [];

  reset(): void { this.out.length = 0; this.aJ0.length = 0; this.aJ1.length = 0; this.aY1.length = 0; this.aId.length = 0; this.cJ0.length = 0; }
  begin(): void { this.cJ0.length = 0; this.cJ1.length = 0; this.cId.length = 0; }
  add(j0: number, j1: number, id: number): void { this.cJ0.push(j0); this.cJ1.push(j1); this.cId.push(id); }

  /** Closes the level `y`: runs equal to a run of the level below grow that box, the others start a new one. */
  end(y: number): void {
    const nA = this.aId.length, nC = this.cId.length;
    const nJ0: number[] = [], nJ1: number[] = [], nY1: number[] = [], nId: number[] = [];
    const used: boolean[] = [];
    for (let c = 0; c < nC; c++) {
      let hit = -1;
      for (let a = 0; a < nA; a++) {
        if (!used[a] && this.aJ0[a] === this.cJ0[c] && this.aJ1[a] === this.cJ1[c] && this.aId[a] === this.cId[c]) { hit = a; break; }
      }
      if (hit >= 0) { used[hit] = true; nJ0.push(this.aJ0[hit]); nJ1.push(this.aJ1[hit]); nY1.push(this.aY1[hit]); nId.push(this.aId[hit]); }
      else { nJ0.push(this.cJ0[c]); nJ1.push(this.cJ1[c]); nY1.push(y); nId.push(this.cId[c]); }
    }
    for (let a = 0; a < nA; a++) if (!used[a]) this.out.push(this.aJ0[a], this.aJ1[a], this.aY1[a], y - 1, this.aId[a]);
    this.aJ0 = nJ0; this.aJ1 = nJ1; this.aY1 = nY1; this.aId = nId;
  }

  /** Writes out the boxes that are still open; `yEnd` = the first level that was NOT built. */
  finish(yEnd: number): void {
    for (let a = 0; a < this.aId.length; a++) this.out.push(this.aJ0[a], this.aJ1[a], this.aY1[a], yEnd - 1, this.aId[a]);
    this.aJ0.length = 0; this.aJ1.length = 0; this.aY1.length = 0; this.aId.length = 0;
  }
}

export class CustomDimensionGenerator {
  readonly dimensionId: string;
  readonly coordinateScale: number;
  readonly cellX: number;
  readonly cellZ: number;
  readonly maxSurfaceY: number;

  private readonly d: TerrainData;
  private readonly b: Record<string, string>;
  private readonly noise = new Noise();
  private readonly floorY: number;
  private readonly carveFloorY: number;
  private readonly airId: string;
  private readonly layoutBlock: string;
  private readonly stoneId: string;
  private readonly bedrockId: string;
  private readonly fillerId: string;
  private readonly rockIds = new Set<string>();
  private readonly surfaceIds = new Set<string>();
  private readonly overlayIds = new Set<string>();
  private readonly attachIds = new Set<string>();
  private readonly plantsByBiome = new Map<string, Array<{ id: string; above: number }>>();
  /** Ore rules with the rarest noise first. */
  private readonly oreRules: OresJson["rules"];
  private readonly oreIds: string[];

  private seed = 0;
  private seedReady = false;

  // ---- caches (all pure functions of the seed, so they can be dropped at any time) ----
  private readonly heights = new Map<number, Int16Array>();
  private lhKx = 0; private lhKz = 0; private lhGrid: Int16Array | undefined;
  private readonly beds = new Map<number, { top: Uint8Array; bits: Uint8Array }>();
  private readonly caveSystems = new Map<number, CaveSystem>();
  private readonly caveMaps = new Map<number, CaveMap>();
  private readonly dryHeights = new Map<number, Int16Array>();
  private readonly treeSpotCache = new Map<number, TreeSpot[]>();
  private readonly siteCache = new Map<number, TreeSpot[]>();
  private readonly lavaSpotCache = new Map<number, LavaSpot[]>();
  private readonly lavaInfoCache = new Map<string, LavaInfo | null>();

  private readonly done = new Set<number>();
  /** chunks whose terrain exists in this session (trees may still be pending) */
  private readonly terrainBuilt = new Set<number>();
  private readonly cooldown = new Map<number, number>();
  private readonly offsetCache = new Map<number, ChunkOffset[]>();
  private readonly wanted = new Map<string, WantedList>();
  private readonly defaultRows: RowPlan;
  /** rowAxis = "view": rows are 1 thick in the direction the player looks/moves and 16 across. */
  private readonly viewRows: boolean;
  private readonly rowPlans = new Map<string, RowPlan>();
  private readonly lastLocations = new Map<string, Vec2>();
  private job: ChunkJob | undefined;
  private readonly stats = { skippedUnloaded: 0, steps: 0, built: 0, failed: 0, found: 0, waitingTrees: 0 };
  private shrines: ShrineRecord[] = [];
  private loadingBoostUntil = 0;
  private idleUntil = 0;
  private chunkHook?: (dimension: Dimension, kx: number, kz: number) => void;
  /** tick when each player last moved (idle building starts after `idleDelayTicks` without moving) */
  private readonly movedAt = new Map<string, { x: number; z: number; tick: number }>();

  // scratch buffers (the generator is single threaded: one step at a time)
  private readonly sFx = new Float64Array(CH);
  private readonly sFz = new Float64Array(CH);
  private readonly merger = new RectMerger();

  /** Called once for every chunk whose build just finished (used for the biome colour). */
  setChunkHook(fn: (dimension: Dimension, kx: number, kz: number) => void): void { this.chunkHook = fn; }

  constructor(opts: DimensionGeneratorOptions) {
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
    this.stoneId = this.id(this.d.shape.blocks.stone);
    {
      const text = LAYOUT_CODE_REV + JSON.stringify(this.d.rivers) + JSON.stringify(this.d.trees) + JSON.stringify(this.d.biomes.map((b) => b.trees));
      let hsh = 5381;
      for (let i = 0; i < text.length; i++) hsh = ((hsh * 33) ^ text.charCodeAt(i)) >>> 0;
      this.layoutBlock = LAYOUT_BLOCKS[hsh % LAYOUT_BLOCKS.length];
    }
    this.bedrockId = this.id(this.d.shape.blocks.bedrock);
    this.fillerId = this.id(this.d.shape.blocks.filler);
    this.maxSurfaceY = this.d.shape.plainsMaxY +
      (this.d.mountains.enabled ? this.d.mountains.height + this.d.mountains.extraHeadroom : 0);
    this.oreRules = this.d.ores.rules.map((r) => ({ ...r, noises: [...r.noises].sort((a, c) => c.threshold - a.threshold) }));
    this.oreIds = this.oreRules.map((r) => this.id(r.block));

    for (const biome of this.d.biomes) {
      this.surfaceIds.add(this.id(biome.surface.primary));
      this.surfaceIds.add(this.id(biome.surface.secondary));
      this.rockIds.add(this.id(biome.surface.rockBlock));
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
    this.noise.setSeed(this.seed);
    this.heights.clear(); this.dryHeights.clear(); this.lhGrid = undefined;
    this.beds.clear();
    this.caveSystems.clear();
    this.caveMaps.clear();
    this.clearShrineCaches();
    this.done.clear();
    this.cooldown.clear();
    this.wanted.clear();
    this.job = undefined;
    this.seedReady = true;
  }

  getSeed(): number { return this.seed; }

  hash2(x: number, z: number, seed = 0): number { return this.noise.hash2(x, z, seed); }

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
  /** Turns "boost" mode off again (the loading screen is gone: the normal budget applies). */
  endLoadingBoost(): void { this.loadingBoostUntil = 0; }
  private get boost(): boolean { return system.currentTick < this.loadingBoostUntil; }

  // =========================================================================
  // Public: shrines (entry points)
  // =========================================================================

  registerShrine(x: number, z: number, r: number): void {
    if (this.shrines.some((s) => s.x === x && s.z === z)) return;
    this.shrines.push({ x, z, r });
    if (this.shrines.length > 400) this.shrines.shift();
    this.clearShrineCaches();
  }

  /**
   * Registers the shrine BEFORE its chunks are generated, so no tree or lava pool is ever created on it.
   * (buildShrine registers it too, this call only has to come first.)
   */
  reserveShrine(x: number, z: number, shrineId?: string): void {
    this.registerShrine(x, z, this.shrineDef(shrineId).treeExclusionRadius);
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

  /** Builds the shrine (platform and fence; the portal is added by the PortalManager) centered on (x,z). */
  buildShrine(dimension: Dimension, x: number, z: number, shrineId?: string): StarterLanding {
    const sh = this.shrineDef(shrineId);
    const r = sh.radius;
    this.registerShrine(x, z, sh.treeExclusionRadius);
    this.ensureArea(dimension, x - r - 1, z - r - 1, x + r + 1, z + r + 1);

    const floor = this.id(sh.blocks.floor);
    const fence = this.id(sh.blocks.fence);
    const air = this.id(sh.blocks.air);
    const platformY = this.topYAt(x, z) + 1;

    // no open area around the shrine: trees stand right next to it; only the pad itself is cleared below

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
  // =========================================================================

  /** Arrival: builds SYNCHRONOUSLY only the chunk under (x,z) so the player can stand. Everything else is streamed. */
  generateAround(dimension: Dimension, x: number, z: number): void {
    this.ensureChunk(dimension, Math.floor(x / CH), Math.floor(z / CH));
  }

  /** Called every tick: runs the current chunk job inside a time budget. */
  tick(): void {
    this.pruneSets();
    let dimension: Dimension;
    try { dimension = world.getDimension(this.dimensionId); } catch { return; }
    const tp = this.d.throughput;
    // a player standing still lets the generator work harder (idle building)
    const idle = !this.boost && system.currentTick < this.idleUntil;
    const budget = this.boost ? tp.loadingBudgetMs : idle ? (tp.idleBudgetMs ?? tp.tickBudgetMs) : tp.tickBudgetMs;
    const maxSteps = this.boost ? tp.loadingRowsPerTick : idle ? (tp.idleRowsPerTick ?? tp.rowsPerTick) : tp.rowsPerTick;
    if (this.wanted.size === 0 && !this.boost) { this.job = undefined; return; } // nobody is here: nothing is generated or kept
    const start = Date.now();
    let steps = 0;
    while (steps < maxSteps && Date.now() - start < budget) {
      if (!this.job) {
        this.job = this.nextJob(dimension);
        if (!this.job) return;
      }
      let finished = false;
      try { finished = !!this.job.gen.next().done; } catch (err) {
        logError("chunk job", err);
        this.cooldown.set(this.job.key, system.currentTick + tp.retryTicks * 5);
        finished = true;
      }
      steps++;
      this.stats.steps++;
      if (finished) this.job = undefined;
    }
  }

  /** Short status text for /scriptevent <prefix>terrain. */
  describe(): string {
    const st = this.stats;
    return "chunks done: " + this.done.size + " | built: " + st.built + " | found complete: " + st.found +
      " | failed: " + st.failed + " | steps: " + st.steps + " | skipped (chunk not loaded): " + st.skippedUnloaded +
      " | trees waiting for neighbours: " + st.waitingTrees + " | job: " + (this.job ? "yes" : "no") + " | pending near: " + this.pendingWork;
  }

  /**
   * Plans what a player needs: a ROUND area whose radius follows the player's render distance.
   * The chunk under the player is built immediately (so the player never sees a hole);
   * the rest is queued nearest-first (a little ahead of where the player is going).
   */
  streamAroundPlayer(player: Player): void {
    let dimension: Dimension;
    let loc: Vec3;
    try { dimension = player.dimension; loc = player.location; } catch { return; }
    if (dimension.id !== this.dimensionId) return;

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
    const offs = this.offsets(rTerrain);

    let sync = 0;
    for (const o of offs) {
      if (o.d > tp.safetyChunks || sync >= tp.safetyMaxChunks) break;
      if (this.done.has(this.ckey(kx + o.dx, kz + o.dz))) continue;
      if (!this.ensureChunk(dimension, kx + o.dx, kz + o.dz)) this.stats.skippedUnloaded++;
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
      if (this.done.has(this.ckey(ckx, ckz))) continue;
      let prio = o.d;
      if (o.d <= NEAR_RING) prio -= 100;
      else if (!idle && o.d > 0) prio -= 0.4 * Math.max(0, (o.dx * dir.x + o.dz * dir.z) / o.d); // a little ahead first
      jobs.push({ kx: ckx, kz: ckz, prio });
    }
    jobs.sort((a, c) => a.prio - c.prio);
    this.wanted.set(pkey, { tick: now, jobs, next: 0, dir, pos: { x: loc.x, z: loc.z }, sig, built: now });
  }

  forgetPlayer(playerKey: string): void { this.wanted.delete(playerKey); this.lastLocations.delete(playerKey); this.movedAt.delete(playerKey); }

  // =========================================================================
  // Damage shield (no teleporting of players: a player inside a block is left where they are)
  // =========================================================================


  // =========================================================================
  // Public: queries
  // =========================================================================

  topYAt(x: number, z: number): number {
    x = Math.floor(x); z = Math.floor(z);
    const kx = x >> 4, kz = z >> 4;
    let g: Int16Array;
    if (this.lhGrid && kx === this.lhKx && kz === this.lhKz) g = this.lhGrid;
    else { g = this.heightGrid(kx, kz); this.lhKx = kx; this.lhKz = kz; this.lhGrid = g; }
    return g[((x & 15) << 4) | (z & 15)];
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

  /** Builds every chunk of a block box completely (used by the shrine). Only loaded chunks. */
  ensureArea(dimension: Dimension, x0: number, z0: number, x1: number, z1: number): boolean {
    let ok = true;
    for (let kz = Math.floor(z0 / CH); kz <= Math.floor(z1 / CH); kz++) {
      for (let kx = Math.floor(x0 / CH); kx <= Math.floor(x1 / CH); kx++) ok = this.ensureChunk(dimension, kx, kz) && ok;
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
        if (w.prio > near) continue;
        if (this.done.has(this.ckey(w.kx, w.kz))) continue;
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
  private clamp(v: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, v)); }
  private lerp(a: number, b: number, t: number): number { return a + (b - a) * t; }
  private ckey(kx: number, kz: number): number { return (kx + 1048576) * 2097152 + (kz + 1048576); }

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
      const n = this.noise.valueNoise(x * s.scale, z * s.scale, s.seed);
      if (n >= s.min && n <= s.max) return biome;
    }
    return list.find((b) => !b.selection) ?? list[0];
  }

  private smoothstep(e0: number, e1: number, v: number): number {
    const t = this.clamp((v - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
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

  private clearShrineCaches(): void {
    this.treeSpotCache.clear();
    this.siteCache.clear();
    this.lavaSpotCache.clear();
    this.lavaInfoCache.clear();
  }

  /** Drops the oldest entry of a cache that grew too big. */
  private trim<K, V>(m: Map<K, V>, max: number): void {
    if (m.size < max) return;
    const oldest = m.keys().next().value;
    if (oldest !== undefined) m.delete(oldest);
  }

  // =========================================================================
  // Terrain shape: height and bedrock maps of one chunk (calculated in bulk, cached)
  // =========================================================================

  /** Surface height of the 16 x 16 columns of a chunk, index (x & 15) << 4 | (z & 15). */
  private heightGrid(kx: number, kz: number): Int16Array {
    const key = this.ckey(kx, kz);
    const hit = this.heights.get(key);
    if (hit) return hit;

    const s = this.d.shape, m = this.d.mountains;
    const ox = kx * CH, oz = kz * CH;
    const fx = this.sFx, fz = this.sFz;
    const out = new Int16Array(CH * CH);
    const sum = new Float64Array(CH * CH);
    const g = new Float64Array(CH * CH);
    for (const o of s.octaves) {
      for (let a = 0; a < CH; a++) { fx[a] = (ox + a) * o.scale; fz[a] = (oz + a) * o.scale; }
      this.noise.sampleGrid(g, fx, fz, CH, CH, o.seed);
      for (let i = 0; i < CH * CH; i++) sum[i] += (g[i] * 2 - 1) * o.amplitude;
    }

    // mountains: skipped for the whole chunk when no column of it has any
    let mh: Float64Array | undefined;
    if (m.enabled) {
      const f = m.frequency;
      const clear = new Float64Array(CH * CH), mask = new Float64Array(CH * CH);
      for (let a = 0; a < CH; a++) { fx[a] = (ox + a) * f + m.regionOffset[0]; fz[a] = (oz + a) * f + m.regionOffset[1]; }
      this.noise.sampleGrid(g, fx, fz, CH, CH, m.regionSeed);
      let any = false;
      for (let a = 0; a < CH; a++) {
        for (let c = 0; c < CH; c++) {
          const i = (a << 4) | c;
          clear[i] = this.smoothstep(m.clearInner, m.clearOuter, Math.hypot(ox + a - m.clearCenter.x, oz + c - m.clearCenter.z));
          mask[i] = this.smoothstep(m.coverage, m.coverage + m.blendWidth, g[i]);
          if (clear[i] > 0 && mask[i] > 0) any = true;
        }
      }
      if (any) {
        const ridge = new Float64Array(CH * CH);
        for (let a = 0; a < CH; a++) { fx[a] = (ox + a) * f * m.ridgeFrequencyMul; fz[a] = (oz + a) * f * m.ridgeFrequencyMul; }
        this.noise.sampleGrid(ridge, fx, fz, CH, CH, m.ridgeSeed);
        const rough: Float64Array[] = [];
        for (const r of m.rough) {
          const rg = new Float64Array(CH * CH);
          for (let a = 0; a < CH; a++) { fx[a] = (ox + a) * r.scale; fz[a] = (oz + a) * r.scale; }
          this.noise.sampleGrid(rg, fx, fz, CH, CH, r.seed);
          rough.push(rg);
        }
        mh = new Float64Array(CH * CH);
        for (let i = 0; i < CH * CH; i++) {
          if (clear[i] <= 0 || mask[i] <= 0) continue;
          const rd = 1 - Math.abs(ridge[i] * 2 - 1);
          const peaks = Math.pow(rd, m.ridgePower);
          let h = (m.baseBody + peaks * (1 - m.baseBody)) * m.height;
          for (let r = 0; r < rough.length; r++) h += (rough[r][i] * 2 - 1) * m.rough[r].amplitude;
          mh[i] = Math.max(0, h) * mask[i] * clear[i];
        }
      }
    }

    const dry = new Int16Array(CH * CH);
    for (let i = 0; i < CH * CH; i++) {
      const plains = this.clamp(s.baseY + Math.round(sum[i]), s.plainsMinY, s.plainsMaxY);
      dry[i] = Math.min(this.maxSurfaceY, plains + (mh ? Math.round(mh[i]) : 0));
      out[i] = this.riverHeight(ox + (i >> 4), oz + (i & 15), dry[i]);
    }
    this.trim(this.heights, MAX_HEIGHT_CACHE);
    this.heights.set(key, out);
    this.trim(this.dryHeights, MAX_HEIGHT_CACHE);
    this.dryHeights.set(key, dry);
    return out;
  }

  /** Surface height of a column after the river carved it (`h` = the height without rivers). Pure function of (x, z, h). */
  private riverHeight(x: number, z: number, h: number): number {
    const R = this.d.rivers;
    if (!R.enabled) return h;
    const t = this.riverT(x, z);
    if (t >= R.bankWidth) return h;
    const rise = h - R.waterLevel;
    const fade = 1 - this.smoothstep(R.mountainFadeFrom, R.mountainFadeTo, rise); // 1 on low ground, 0 on mountains
    if (fade <= 0) return h;
    let target: number;
    if (t <= 1) target = R.waterLevel - 1 - Math.round(R.depth * (1 - t * t));
    else target = Math.round(h + (R.waterLevel - 1 - h) * (1 - this.smoothstep(1, R.bankWidth, t)));
    let result = Math.min(h, target);
    // islands: patches of the channel where the ground comes up above the water (never at the channel edge)
    const I = R.islands;
    if (I.enabled && t < 1) {
      const v = this.noise.valueNoise(x * I.scale, z * I.scale, I.seed);
      const lift = ((v - I.threshold) / (1 - I.threshold)) * this.smoothstep(1, 0.6, t);
      if (lift > 0) result = Math.max(result, R.waterLevel - 2 + Math.round(lift * (I.height + 3)));
    }
    return Math.max(this.floorY + 8, Math.round(h + (result - h) * fade));
  }

  /** Distance from the river centre line in units of the channel half width (< 1 = inside the channel). */
  private riverT(x: number, z: number): number {
    const R = this.d.rivers, W = R.warp, V = R.widthVariation;
    const wx = (this.noise.valueNoise(x * W.scale, z * W.scale, W.seed) * 2 - 1) * W.amplitude / R.frequency;
    const wz = (this.noise.valueNoise(x * W.scale + 91.7, z * W.scale - 47.3, W.seed + 1) * 2 - 1) * W.amplitude / R.frequency;
    const n = this.noise.valueNoise((x + wx) * R.frequency, (z + wz) * R.frequency, R.seed);
    const width = R.halfWidth * (1 + (this.noise.valueNoise(x * V.scale, z * V.scale, V.seed) * 2 - 1) * V.amount);
    return Math.abs(n * 2 - 1) / width;
  }

  /** True when a river (channel or bank) is within `r` blocks of (x, z). Samples the centre and a ring. */
  private riverNear(x: number, z: number, r: number): boolean {
    const R = this.d.rivers;
    if (!R.enabled) return false;
    const lim = R.bankWidth + 0.8;
    if (this.riverT(x, z) < lim) return true;
    for (let a = 0; a < 12; a++) {
      const ang = (a / 12) * Math.PI * 2;
      if (this.riverT(x + Math.cos(ang) * r, z + Math.sin(ang) * r) < lim || this.riverT(x + Math.cos(ang) * r * 0.5, z + Math.sin(ang) * r * 0.5) < lim) return true;
    }
    return false;
  }

  /** A point on dry ground at or near (x, z): new shrines are never built inside a river. Deterministic. */
  dryPoint(x: number, z: number): Vec2 {
    x = Math.floor(x); z = Math.floor(z);
    if (!this.d.rivers.enabled) return { x, z };
    const wet = (px: number, pz: number): boolean => this.topYAt(px, pz) < this.d.rivers.waterLevel + 1 || this.riverT(px, pz) < this.d.rivers.bankWidth * 0.8;
    if (!wet(x, z)) return { x, z };
    for (let r = 4; r <= 160; r += 4) {
      for (let a = 0; a < 16; a++) {
        const px = x + Math.round(Math.cos((a / 16) * Math.PI * 2) * r), pz = z + Math.round(Math.sin((a / 16) * Math.PI * 2) * r);
        if (!wet(px, pz) && !wet(px + 3, pz) && !wet(px - 3, pz) && !wet(px, pz + 3) && !wet(px, pz - 3)) return { x: px, z: pz };
      }
    }
    return { x, z };
  }

  /** Random bedrock layers above the floor: `top` = highest layer present (0 = none), `bits` = which layers (bit n = layer n+1). */
  private bedGrid(kx: number, kz: number): { top: Uint8Array; bits: Uint8Array } {
    const key = this.ckey(kx, kz);
    const hit = this.beds.get(key);
    if (hit) return hit;
    const chances = this.d.shape.bedrockChances;
    const layers = this.d.shape.bedrockLayers;
    const ox = kx * CH, oz = kz * CH;
    const top = new Uint8Array(CH * CH), bits = new Uint8Array(CH * CH);
    for (let i = 0; i < CH * CH; i++) {
      const x = ox + (i >> 4), z = oz + (i & 15);
      for (let layer = 1; layer < layers; layer++) {
        if (this.noise.hash3(x, this.floorY + layer, z, 901 + layer) < (chances[layer - 1] ?? 0.5)) { bits[i] |= 1 << (layer - 1); top[i] = layer; }
      }
    }
    const res = { top, bits };
    this.trim(this.beds, 256);
    this.beds.set(key, res);
    return res;
  }

  private surfaceBlockFor(biome: BiomeJson, x: number, z: number, topY: number): string {
    const s = biome.surface;
    const rock = s.rockLineY;
    if (topY >= rock) return this.id(s.rockBlock);
    if (topY >= rock - s.rockBlendBlocks && this.noise.hash2(x, z, 97) < (topY - (rock - s.rockBlendBlocks)) / s.rockBlendBlocks) {
      return this.id(s.rockBlock);
    }
    return this.noise.hash2(x, z, 91) > 1 - s.primaryChance ? this.id(s.primary) : this.id(s.secondary);
  }

  // =========================================================================
  // Blocks
  // =========================================================================

  private setBlockType(dimension: Dimension, loc: Vec3, typeId: string): boolean {
    try { dimension.setBlockType(loc, typeId); return true; } catch (err) { this.noteFillError(err); return false; }
  }
  private blockTypeId(dimension: Dimension, loc: Vec3): string | undefined {
    try { return dimension.getBlock(loc)?.typeId; } catch { return undefined; }
  }

  /** One box fill; never throws. */
  private fillBox(
    dimension: Dimension, x1: number, y1: number, z1: number, x2: number, y2: number, z2: number,
    block: string | BlockPermutation, options?: BlockFillOptions,
  ): boolean {
    if (y2 < y1 || x2 < x1 || z2 < z1) return true;
    try {
      dimension.fillBlocks(new BlockVolume({ x: x1, y: y1, z: z1 }, { x: x2, y: y2, z: z2 }), block, options);
      return true;
    } catch (err) { this.noteFillError(err); return false; }
  }

  private fillColumnRun(dimension: Dimension, x: number, z: number, y1: number, y2: number, typeId: string): boolean {
    if (y2 < y1) return true;
    if (y1 === y2) return this.setBlockType(dimension, { x, y: y1, z }, typeId);
    return this.fillBox(dimension, x, y1, z, x, y2, z, typeId);
  }

  /** World X of cell `j` of row `row` in the chunk at origin (ox, oz). */
  private rx(rp: RowPlan, ox: number, row: number, j: number): number { return rp.alongX ? ox + j : ox + row; }
  /** World Z of cell `j` of row `row`. */
  private rz(rp: RowPlan, oz: number, row: number, j: number): number { return rp.alongX ? oz + row : oz + j; }
  /** Column index (x & 15) << 4 | (z & 15) of cell `j` of row `row`. */
  private colOf(rp: RowPlan, row: number, j: number): number { return rp.alongX ? (j << 4) | row : (row << 4) | j; }

  /** Cells a..b of a row, y1..y2, with ONE fillBlocks call. */
  private fillSeg(
    dimension: Dimension, rp: RowPlan, ox: number, oz: number, row: number, a: number, b: number, y1: number, y2: number,
    block: string, options?: BlockFillOptions,
  ): boolean {
    return this.fillBox(dimension, this.rx(rp, ox, row, a), y1, this.rz(rp, oz, row, a), this.rx(rp, ox, row, b), y2, this.rz(rp, oz, row, b), block, options);
  }

  private lastFillError = "";
  private warnHook?: (msg: string) => void;
  private readonly warned = new Set<string>();
  /** Receives one short message per kind of problem (main.ts shows it in chat so the cause is visible in-game). */
  setWarnHook(fn: (msg: string) => void): void { this.warnHook = fn; }
  private warnOnce(key: string, msg: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    try { this.warnHook?.(msg); } catch {}
  }
  private noteFillError(err: unknown): void {
    try { this.lastFillError = String((err as { message?: unknown })?.message ?? err); } catch { this.lastFillError = "unknown"; }
  }

  // =========================================================================
  // Caves (systems are cached per cave-grid cell; the carving of a chunk is calculated as spans per column)
  // =========================================================================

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
    const hit = this.caveSystems.get(cacheKey);
    if (hit) return hit;

    const c = this.d.caves;
    const sys: CaveSystem = { spheres: [], openings: [], ravines: [], x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity };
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
    // deep systems: independent of the surface ones, long and wide, living near the bedrock floor
    const deepRng = this.makeRng(this.seedFromNumbers(this.seed, gx, gz, 1511));
    if (deepRng() <= (c.deepSystemChance ?? 0)) {
      const deepCount = 1 + (deepRng() < (c.deepExtraChance ?? 0) ? 1 : 0);
      const dMaxY = Math.max(this.carveFloorY + 10, c.deepMaxY ?? 54);
      for (let di = 0; di < deepCount; di++) {
        const dSeed = this.seedFromNumbers(cellSeed, di, 1553);
        const r = this.makeRng(dSeed);
        const sx = gx * c.cellSize + c.cellSize * 0.5 + (r() - 0.5) * c.cellSize * 0.9;
        const sz = gz * c.cellSize + c.cellSize * 0.5 + (r() - 0.5) * c.cellSize * 0.9;
        const sy = this.carveFloorY + 6 + Math.floor(r() * Math.max(4, dMaxY - this.carveFloorY - 6));
        const len = Math.floor((c.minStepLength + r() * (c.maxStepLength - c.minStepLength + 1)) * (c.deepLengthScale ?? 1.3));
        const rad = (c.deepRadiusMin ?? 2.4) + r() * (c.deepRadiusVariance ?? 1.8);
        this.walkCave(sys.spheres, sx, sy, sz, r() * Math.PI * 2, (r() - 0.5) * 0.16, len, rad, dSeed, 0);
      }
    }
    for (const s of sys.spheres) {
      if (s.x - s.r < sys.x0) sys.x0 = s.x - s.r;
      if (s.x + s.r > sys.x1) sys.x1 = s.x + s.r;
      if (s.z - s.r < sys.z0) sys.z0 = s.z - s.r;
      if (s.z + s.r > sys.z1) sys.z1 = s.z + s.r;
    }
    this.trim(this.caveSystems, 384);
    this.caveSystems.set(cacheKey, sys);
    return sys;
  }

  /** Cave systems of every cave-grid cell whose caves can reach the chunk (margin from caves.json). */
  private systemsNear(kx: number, kz: number): CaveSystem[] {
    const c = this.d.caves;
    const ox = kx * CH, oz = kz * CH;
    const minX = Math.floor((ox - c.margin) / c.cellSize), maxX = Math.floor((ox + CH - 1 + c.margin) / c.cellSize);
    const minZ = Math.floor((oz - c.margin) / c.cellSize), maxZ = Math.floor((oz + CH - 1 + c.margin) / c.cellSize);
    const out: CaveSystem[] = [];
    for (let gx = minX; gx <= maxX; gx++) for (let gz = minZ; gz <= maxZ; gz++) out.push(this.caveSystemAt(gx, gz));
    return out;
  }

  private addSpan(cm: CaveMap, col: number, lo: number, hi: number): void {
    if (hi < lo) return;
    cm.touched[col] = 1;
    if (hi > cm.maxHi[col]) cm.maxHi[col] = hi;
    const list = cm.spans[col];
    if (list) list.push(lo, hi); else cm.spans[col] = [lo, hi];
  }

  private spanEllipsoid(
    cm: CaveMap, ox: number, oz: number, h: Int16Array, bed: Uint8Array,
    ex: number, ey: number, ez: number, radiusXZ: number, radiusY: number,
  ): void {
    const minX = Math.max(ox, Math.floor(ex - radiusXZ)), maxX = Math.min(ox + CH - 1, Math.ceil(ex + radiusXZ));
    const minZ = Math.max(oz, Math.floor(ez - radiusXZ)), maxZ = Math.min(oz + CH - 1, Math.ceil(ez + radiusXZ));
    for (let x = minX; x <= maxX; x++) {
      for (let z = minZ; z <= maxZ; z++) {
        const nx = (x + 0.5 - ex) / radiusXZ, nz = (z + 0.5 - ez) / radiusXZ;
        const h2 = nx * nx + nz * nz;
        if (h2 > 1) continue;
        const half = radiusY * Math.sqrt(1 - h2);
        const col = ((x - ox) << 4) | (z - oz);
        const yLo = Math.max(this.carveFloorY, this.floorY + bed[col] + 1, Math.ceil(ey - half - 0.5));
        const yHi = Math.min(this.maxSurfaceY + 2, Math.floor(ey + half - 0.5));
        this.addSpan(cm, col, yLo, yHi);
      }
    }
  }

  private spanSphere(cm: CaveMap, ox: number, oz: number, h: Int16Array, bed: Uint8Array, s: CaveSphere): void {
    const minX = Math.max(ox, Math.floor(s.x - s.r)), maxX = Math.min(ox + CH - 1, Math.ceil(s.x + s.r));
    const minZ = Math.max(oz, Math.floor(s.z - s.r)), maxZ = Math.min(oz + CH - 1, Math.ceil(s.z + s.r));
    for (let x = minX; x <= maxX; x++) {
      for (let z = minZ; z <= maxZ; z++) {
        const nx = (x + 0.5 - s.x) / s.r, nz = (z + 0.5 - s.z) / s.r;
        const h2 = nx * nx + nz * nz;
        if (h2 > 1) continue;
        const half = s.r * Math.sqrt(1 - h2);
        const col = ((x - ox) << 4) | (z - oz);
        const yLo = Math.max(this.carveFloorY, this.floorY + bed[col] + 1, Math.ceil(s.y - half - 0.5));
        const yHi = Math.min(this.maxSurfaceY + 1, h[col] + 1, Math.floor(s.y + half - 0.5));
        this.addSpan(cm, col, yLo, yHi);
      }
    }
  }

  private spanOpening(cm: CaveMap, ox: number, oz: number, h: Int16Array, bed: Uint8Array, op: CaveOpening): void {
    for (let i = 0; i < op.length; i++) {
      const p = i / Math.max(1, op.length - 1);
      const x = op.x + Math.cos(op.yaw) * i * 1.4, z = op.z + Math.sin(op.yaw) * i * 1.4;
      const y = op.topY - p * (3.0 + op.bottomRadius * 1.8);
      const rXZ = this.lerp(op.topRadius, op.bottomRadius, p) * (1.0 + Math.sin(p * Math.PI) * 0.16);
      if (x + rXZ < ox - 1 || x - rXZ > ox + CH || z + rXZ < oz - 1 || z - rXZ > oz + CH) continue;
      this.spanEllipsoid(cm, ox, oz, h, bed, x, y, z, rXZ, rXZ * (1.08 - p * 0.2));
    }
  }

  private spanRavine(cm: CaveMap, ox: number, oz: number, h: Int16Array, bed: Uint8Array, rv: CaveRavine): void {
    const lateral = this.noise.hash2(rv.x, rv.z, rv.seed) * Math.PI;
    for (let i = 0; i < rv.length; i++) {
      const p = i / Math.max(1, rv.length - 1);
      const wave = Math.sin(p * Math.PI * 1.2 + lateral);
      const x = rv.x + Math.cos(rv.yaw) * i * 1.75 + Math.cos(rv.yaw + Math.PI / 2) * wave * 1.3;
      const z = rv.z + Math.sin(rv.yaw) * i * 1.75 + Math.sin(rv.yaw + Math.PI / 2) * wave * 1.3;
      const y = rv.topY - 1.2 - p * (5.5 + rv.width * 1.6);
      const r = rv.width * (1.16 - p * 0.26);
      if (x + r < ox - 1 || x - r > ox + CH || z + r < oz - 1 || z - r > oz + CH) continue;
      this.spanEllipsoid(cm, ox, oz, h, bed, x, y, z, r, rv.width * (1.38 - p * 0.48));
    }
  }

  /** Everything the caves carve out of chunk (kx, kz), merged per column. Pure function of the seed (cached). */
  private caveMapOf(kx: number, kz: number): CaveMap {
    const key = this.ckey(kx, kz);
    const hit = this.caveMaps.get(key);
    if (hit) return hit;

    const ox = kx * CH, oz = kz * CH;
    const h = this.heightGrid(kx, kz);
    const bed = this.bedGrid(kx, kz).top;
    const cm: CaveMap = { touched: new Uint8Array(CH * CH), maxHi: new Int16Array(CH * CH).fill(NO_CAVE), spans: new Array<number[] | undefined>(CH * CH) };

    for (const sys of this.systemsNear(kx, kz)) {
      if (sys.spheres.length > 0 && sys.x1 >= ox - 1 && sys.x0 <= ox + CH && sys.z1 >= oz - 1 && sys.z0 <= oz + CH) {
        for (const s of sys.spheres) {
          if (s.x + s.r < ox - 1 || s.x - s.r > ox + CH || s.z + s.r < oz - 1 || s.z - s.r > oz + CH) continue;
          this.spanSphere(cm, ox, oz, h, bed, s);
        }
      }
      for (const op of sys.openings) this.spanOpening(cm, ox, oz, h, bed, op);
      for (const rv of sys.ravines) this.spanRavine(cm, ox, oz, h, bed, rv);
    }

    // merge the spans of every column (overlapping or touching spans become one) and cut them at the surface
    const riverOn = this.d.rivers.enabled;
    for (let col = 0; col < CH * CH; col++) {
      const list = cm.spans[col];
      if (!list) continue;
      const n = list.length >> 1;
      for (let i = 1; i < n; i++) { // insertion sort by lo
        const lo = list[2 * i], hi = list[2 * i + 1];
        let k = i - 1;
        while (k >= 0 && list[2 * k] > lo) { list[2 * k + 2] = list[2 * k]; list[2 * k + 3] = list[2 * k + 1]; k--; }
        list[2 * k + 2] = lo; list[2 * k + 3] = hi;
      }
      let cut = h[col] + 1;
      // never a cave in or beside a river: the bed stays sealed (no holes in the water)
      if (riverOn && this.riverT(ox + (col >> 4), oz + (col & 15)) < this.d.rivers.bankWidth + 0.5) cut = Math.min(cut, h[col] - 4);
      const merged: number[] = [];
      let curLo = list[0], curHi = list[1];
      for (let i = 1; i < n; i++) {
        const lo = list[2 * i], hi = list[2 * i + 1];
        if (lo <= curHi + 1) { if (hi > curHi) curHi = hi; }
        else { if (Math.min(curHi, cut) >= curLo) merged.push(curLo, Math.min(curHi, cut)); curLo = lo; curHi = hi; }
      }
      if (Math.min(curHi, cut) >= curLo) merged.push(curLo, Math.min(curHi, cut));
      cm.spans[col] = merged.length > 0 ? merged : undefined;
    }
    this.trim(this.caveMaps, 128);
    this.caveMaps.set(key, cm);
    return cm;
  }

  private caveHiAt(x: number, z: number): number {
    return this.caveMapOf(x >> 4, z >> 4).maxHi[((x & 15) << 4) | (z & 15)];
  }

  /** Air for the caves of one row. Equal spans of neighbouring columns share ONE fill. */
  private emitCaves(dimension: Dimension, rp: RowPlan, ctx: ChunkCtx, row: number): boolean {
    const cm = ctx.cave;
    let ok = true;
    const rLo: number[] = [], rHi: number[] = [], rStart: number[] = [], rLast: number[] = [];
    for (let j = 0; j < CH; j++) {
      const list = cm.spans[this.colOf(rp, row, j)];
      if (list) {
        for (let i = 0; i < list.length; i += 2) {
          const lo = list[i], hi = list[i + 1];
          let found = -1;
          for (let r = 0; r < rLo.length; r++) if (rLast[r] === j - 1 && rLo[r] === lo && rHi[r] === hi) { found = r; break; }
          if (found >= 0) rLast[found] = j;
          else { rLo.push(lo); rHi.push(hi); rStart.push(j); rLast.push(j); }
        }
      }
      for (let r = rLo.length - 1; r >= 0; r--) {
        if (rLast[r] >= j) continue;
        ok = this.fillSeg(dimension, rp, ctx.ox, ctx.oz, row, rStart[r], rLast[r], rLo[r], rHi[r], this.airId) && ok;
        rLo.splice(r, 1); rHi.splice(r, 1); rStart.splice(r, 1); rLast.splice(r, 1);
      }
    }
    for (let r = 0; r < rLo.length; r++) ok = this.fillSeg(dimension, rp, ctx.ox, ctx.oz, row, rStart[r], rLast[r], rLo[r], rHi[r], this.airId) && ok;
    return ok;
  }

  // =========================================================================
  // Ores of a chunk (calculated, then written with the rows)
  // =========================================================================

  /**
   * Ores of a whole chunk. For every rule the rarest noise is evaluated on its coarse lattice: a lattice cell whose
   * 8 corners are all below the threshold cannot hold ore, and inside a cell the noise is a plain interpolation between
   * the corner values, so it is evaluated per column from the 4 vertical edges. The other noises of the rule are
   * evaluated only for the few blocks that pass. The result is the same set of blocks as testing every block.
   */
  private *collectOres(ctx: ChunkCtx, rp: RowPlan): Generator<void, number[][], void> {
    const rows: number[][] = [];
    for (let i = 0; i < CH; i++) rows.push([]);
    const { ox, oz, h, bedTop } = ctx;
    const dirt = this.d.shape.dirtThickness;
    const yTop = Math.min(this.d.ores.scanMaxY, this.maxSurfaceY);
    const YH = yTop - this.floorY + 1;
    const claimed = new Uint8Array(CH * CH * YH);

    for (let ri = 0; ri < this.oreRules.length; ri++) {
      const rule = this.oreRules[ri];
      const n0 = rule.noises[0];
      const yLo = Math.max(rule.minY, this.floorY + 1);
      if (!n0 || yLo > yTop) continue;
      const s = n0.scale, offX = n0.offset[0], offY = n0.offset[1], offZ = n0.offset[2], thr = n0.threshold;
      const nyy = yTop - yLo + 1;

      // per axis: lattice cell and interpolation weight of every position
      const xi = new Int32Array(CH), xt = new Float64Array(CH), zi = new Int32Array(CH), zt = new Float64Array(CH);
      const yi = new Int32Array(nyy), yt = new Float64Array(nyy);
      let i0 = Infinity, i1 = -Infinity, k0 = Infinity, k1 = -Infinity, j0 = Infinity, j1 = -Infinity;
      for (let a = 0; a < CH; a++) {
        let f = (ox + a) * s + offX; let fl = Math.floor(f); xi[a] = fl; xt[a] = fade(f - fl);
        if (fl < i0) i0 = fl; if (fl > i1) i1 = fl;
        f = (oz + a) * s + offZ; fl = Math.floor(f); zi[a] = fl; zt[a] = fade(f - fl);
        if (fl < k0) k0 = fl; if (fl > k1) k1 = fl;
      }
      for (let b = 0; b < nyy; b++) {
        const f = (yLo + b) * s + offY; const fl = Math.floor(f); yi[b] = fl; yt[b] = fade(f - fl);
        if (fl < j0) j0 = fl; if (fl > j1) j1 = fl;
      }
      const ni = i1 - i0 + 2, nj = j1 - j0 + 2, nk = k1 - k0 + 2;
      const nodes = new Float64Array(ni * nj * nk);
      for (let a = 0; a < ni; a++) for (let b = 0; b < nj; b++) for (let c = 0; c < nk; c++) {
        nodes[(a * nj + b) * nk + c] = this.noise.hash3(i0 + a, j0 + b, k0 + c, n0.seed);
      }
      // positions of every lattice cell (positions grow with the cell index)
      const xS = new Int32Array(i1 - i0 + 1).fill(-1), xE = new Int32Array(i1 - i0 + 1);
      const zS = new Int32Array(k1 - k0 + 1).fill(-1), zE = new Int32Array(k1 - k0 + 1);
      const yS = new Int32Array(j1 - j0 + 1).fill(-1), yE = new Int32Array(j1 - j0 + 1);
      for (let a = 0; a < CH; a++) {
        const c = xi[a] - i0; if (xS[c] < 0) xS[c] = a; xE[c] = a;
        const e = zi[a] - k0; if (zS[e] < 0) zS[e] = a; zE[e] = a;
      }
      for (let b = 0; b < nyy; b++) { const c = yi[b] - j0; if (yS[c] < 0) yS[c] = b; yE[c] = b; }
      const sx = nj * nk;

      for (let i = i0; i <= i1; i++) {
        const xa = xS[i - i0]; if (xa < 0) continue;
        const xb = xE[i - i0];
        for (let k = k0; k <= k1; k++) {
          const za = zS[k - k0]; if (za < 0) continue;
          const zb = zE[k - k0];
          for (let j = j0; j <= j1; j++) {
            const ya = yS[j - j0]; if (ya < 0) continue;
            const yb = yE[j - j0];
            const base = ((i - i0) * nj + (j - j0)) * nk + (k - k0);
            const c000 = nodes[base], c001 = nodes[base + 1], c010 = nodes[base + nk], c011 = nodes[base + nk + 1];
            const c100 = nodes[base + sx], c101 = nodes[base + sx + 1], c110 = nodes[base + sx + nk], c111 = nodes[base + sx + nk + 1];
            if (c000 <= thr && c001 <= thr && c010 <= thr && c011 <= thr && c100 <= thr && c101 <= thr && c110 <= thr && c111 <= thr) continue;

            for (let a = xa; a <= xb; a++) {
              const tx = xt[a];
              for (let c = za; c <= zb; c++) {
                const tz = zt[c];
                const w00 = (1 - tx) * (1 - tz), w10 = tx * (1 - tz), w01 = (1 - tx) * tz, w11 = tx * tz;
                const v0 = w00 * c000 + w10 * c100 + w01 * c001 + w11 * c101;
                const v1 = w00 * c010 + w10 * c110 + w01 * c011 + w11 * c111;
                if (v0 <= thr && v1 <= thr) continue;
                const col = (a << 4) | c;
                const topY = h[col];
                const maxY = Math.min(yTop, topY - dirt - 1, topY - rule.maxBelowTop);
                const minY = Math.max(yLo, this.floorY + bedTop[col] + 1);
                for (let b = ya; b <= yb; b++) {
                  const y = yLo + b;
                  if (y < minY || y > maxY) continue;
                  if (v0 + (v1 - v0) * yt[b] <= thr) continue;
                  const ci = col * YH + (y - this.floorY);
                  if (claimed[ci]) continue;
                  let pass = true;
                  for (let q = 1; q < rule.noises.length; q++) {
                    const n = rule.noises[q];
                    if (this.noise.valueNoise3D((ox + a) * n.scale + n.offset[0], y * n.scale + n.offset[1], (oz + c) * n.scale + n.offset[2], n.seed) <= n.threshold) { pass = false; break; }
                  }
                  if (!pass) continue;
                  claimed[ci] = 1;
                  if (rp.alongX) rows[c].push(a, y, ri); else rows[a].push(c, y, ri);
                }
              }
            }
          }
        }
      }
      yield; // one rule per step keeps every step short
    }
    return rows;
  }

  /** Ores of one row: neighbouring blocks of one ore become one fill (runs along the row, then equal runs stacked in y). */
  private emitOres(dimension: Dimension, rp: RowPlan, ctx: ChunkCtx, row: number): boolean {
    const list = ctx.oreRows[row];
    const n = list.length / 3;
    if (n === 0) return true;
    const keys: number[] = new Array<number>(n);
    for (let i = 0; i < n; i++) keys[i] = list[i * 3 + 2] * 4096 + list[i * 3 + 1] * 16 + list[i * 3];
    keys.sort((a, c) => a - c);
    // runs along the row: [ore, y, j0, j1]
    const runs: number[] = [];
    let ore = -1, y = -1, j0 = 0, j1 = 0;
    for (let i = 0; i < n; i++) {
      const k = keys[i], j = k & 15, ky = (k >> 4) & 255, ko = k >> 12;
      if (ore === ko && y === ky && j === j1 + 1) { j1 = j; continue; }
      if (ore >= 0) runs.push(ore, y, j0, j1);
      ore = ko; y = ky; j0 = j; j1 = j;
    }
    runs.push(ore, y, j0, j1);
    // stack equal runs of consecutive y
    const nr = runs.length / 4;
    const keys2: number[] = new Array<number>(nr);
    for (let i = 0; i < nr; i++) keys2[i] = (((runs[i * 4] * 16 + runs[i * 4 + 2]) * 16 + runs[i * 4 + 3]) * 256) + runs[i * 4 + 1];
    keys2.sort((a, c) => a - c);
    let ok = true;
    let cur = -1, y1 = 0, y2 = 0;
    const flush = (): void => {
      if (cur < 0) return;
      const jb = Math.floor(cur / 256) % 16, ja = Math.floor(cur / 4096) % 16, ko = Math.floor(cur / 65536);
      ok = this.fillSeg(dimension, rp, ctx.ox, ctx.oz, row, ja, jb, y1, y2, this.oreIds[ko]) && ok;
    };
    for (let i = 0; i < nr; i++) {
      const k = keys2[i], ky = k % 256, grp = Math.floor(k / 256);
      if (cur >= 0 && Math.floor(cur / 256) === grp && ky === y2 + 1) { y2 = ky; continue; }
      flush();
      cur = grp * 256; y1 = ky; y2 = ky;
    }
    flush();
    return ok;
  }

  // =========================================================================
  // Rows: base, ores, caves, lava, plants and cave moss of one row, in one step
  // =========================================================================

  /** Palette of the block ids that appear in the surface layers of a row (small ints for the box merger). */
  private readonly layerPalette: string[] = [];
  private layerIndex(id: string): number {
    let i = this.layerPalette.indexOf(id);
    if (i < 0) { i = this.layerPalette.length; this.layerPalette.push(id); }
    return i;
  }

  private buildRow(dimension: Dimension, rp: RowPlan, ctx: ChunkCtx, row: number): boolean {
    const s = this.d.shape;
    const { ox, oz, h } = ctx;
    const dirt = s.dirtThickness;
    const rivers = this.d.rivers, bedId = this.id(rivers.bedBlock);
    let ok = true;

    const tops = new Int32Array(CH), topIdx = new Int32Array(CH), rock = new Uint8Array(CH);
    const topIds: string[] = [];
    let minTop = Infinity, maxTop = -Infinity;
    for (let j = 0; j < CH; j++) {
      const x = this.rx(rp, ox, row, j), z = this.rz(rp, oz, row, j);
      const t = h[this.colOf(rp, row, j)];
      const id = rivers.enabled && t < rivers.waterLevel ? bedId : this.surfaceBlockFor(this.biomeAt(x, z), x, z, t);
      tops[j] = t; topIds.push(id); topIdx[j] = this.layerIndex(id); rock[j] = this.rockIds.has(id) ? 1 : 0;
      if (t < minTop) minTop = t;
      if (t > maxTop) maxTop = t;
    }
    const stoneIdx = this.layerIndex(this.stoneId), fillerIdx = this.layerIndex(this.fillerId), bedrockIdx = this.layerIndex(this.bedrockId);
    const stoneTop = minTop - dirt - 1;
    const mg = this.merger;

    // stone under everything, then the surface layers (stone / dirt / top) of the columns that stick out
    ok = this.fillSeg(dimension, rp, ox, oz, row, 0, CH - 1, this.floorY + 1, stoneTop, this.stoneId) && ok;
    mg.reset();
    for (let y = stoneTop + 1; y <= maxTop; y++) {
      mg.begin();
      let runStart = -1, runId = -1;
      for (let j = 0; j <= CH; j++) {
        let id = -1;
        if (j < CH) {
          const t = tops[j];
          if (y > t) id = -1;
          else if (y === t) id = topIdx[j];
          else if (y >= t - dirt) id = rock[j] ? topIdx[j] : fillerIdx;
          else id = stoneIdx;
        }
        if (runStart >= 0 && id !== runId) { mg.add(runStart, j - 1, runId); runStart = -1; }
        if (runStart < 0 && id >= 0) { runStart = j; runId = id; }
      }
      mg.end(y);
    }
    mg.finish(maxTop + 1);
    ok = this.emitBoxes(dimension, rp, ox, oz, row) && ok;

    // rivers: water above the river bed, up to the water level (neighbouring columns of the same depth are one fill)
    if (rivers.enabled && minTop < rivers.waterLevel) {
      const water = this.id(rivers.waterBlock);
      let start = -1;
      for (let j = 0; j <= CH; j++) {
        const wet = j < CH && tops[j] < rivers.waterLevel;
        if (start >= 0 && (!wet || tops[j] !== tops[start])) {
          ok = this.fillSeg(dimension, rp, ox, oz, row, start, j - 1, tops[start] + 1, rivers.waterLevel, water) && ok;
          start = -1;
        }
        if (start < 0 && wet) start = j;
      }
    }

    // random bedrock layers: equal runs of neighbouring layers are one box
    mg.reset();
    for (let layer = 1; layer < s.bedrockLayers; layer++) {
      mg.begin();
      let runStart = -1;
      for (let j = 0; j <= CH; j++) {
        const has = j < CH && (ctx.bedBits[this.colOf(rp, row, j)] & (1 << (layer - 1))) !== 0;
        if (has && runStart < 0) runStart = j;
        else if (!has && runStart >= 0) { mg.add(runStart, j - 1, bedrockIdx); runStart = -1; }
      }
      mg.end(this.floorY + layer);
    }
    mg.finish(this.floorY + s.bedrockLayers);
    ok = this.emitBoxes(dimension, rp, ox, oz, row) && ok;

    ok = this.emitOres(dimension, rp, ctx, row) && ok;
    ok = this.emitCaves(dimension, rp, ctx, row) && ok;
    const lavaTouched = new Uint8Array(CH);
    if (ctx.lava.length > 0) ok = this.applyLavaRow(dimension, rp, ctx, row, lavaTouched) && ok;
    ok = this.decorateRow(dimension, rp, ctx, row, topIds, lavaTouched) && ok;
    return ok;
  }

  private emitBoxes(dimension: Dimension, rp: RowPlan, ox: number, oz: number, row: number): boolean {
    const out = this.merger.out;
    let ok = true;
    for (let i = 0; i < out.length; i += 5) {
      ok = this.fillSeg(dimension, rp, ox, oz, row, out[i], out[i + 1], out[i + 2], out[i + 3], this.layerPalette[out[i + 4]]) && ok;
    }
    out.length = 0;
    return ok;
  }

  // ---- decoration: decided from the formulas, nothing is read from the world ----

  private decorateRow(
    dimension: Dimension, rp: RowPlan, ctx: ChunkCtx, row: number, topIds: string[], lavaTouched: Uint8Array,
  ): boolean {
    const { ox, oz, h } = ctx;
    const biome = this.biomeAt(this.rx(rp, ox, row, CH >> 1), this.rz(rp, oz, row, CH >> 1));
    const plants = this.plantsByBiome.get(biome.id) ?? [];
    const cm = biome.decoration.ceilingMoss;
    let ok = true;

    // plants: neighbouring cells with the same plant on the same level are one fill
    let runStart = -1, runId = "", runY = 0;
    for (let j = 0; j <= CH; j++) {
      let id = "", topY = 0;
      if (j < CH) {
        const x = this.rx(rp, ox, row, j), z = this.rz(rp, oz, row, j), col = this.colOf(rp, row, j);
        topY = h[col];
        if (this.noise.hash2(x, z, 107) > 1 - biome.decoration.surfaceChance && this.surfaceIds.has(topIds[j]) && lavaTouched[j] === 0 && !this.carvedAt(ctx.cave, col, topY)) {
          const r = this.noise.hash2(x, z, 181);
          for (const p of plants) if (r > p.above) { id = p.id; break; }
        }
      }
      if (runStart >= 0 && (id !== runId || topY !== runY)) {
        ok = this.fillSeg(dimension, rp, ox, oz, row, runStart, j - 1, runY + 1, runY + 1, runId) && ok;
        runStart = -1;
      }
      if (runStart < 0 && id !== "") { runStart = j; runId = id; runY = topY; }
    }

    // hanging moss under the cave ceilings of the row
    for (let j = 0; j < CH; j++) {
      const col = this.colOf(rp, row, j);
      const spans = ctx.cave.spans[col];
      if (!spans) continue;
      const topY = h[col];
      if (topY - 6 <= this.carveFloorY + 3) continue;
      const x = this.rx(rp, ox, row, j), z = this.rz(rp, oz, row, j);
      if (this.noise.hash2(x, z, 611) < cm.columnSkipChance) continue;
      const minY = this.carveFloorY + 4;
      for (let i = spans.length - 2; i >= 0; i -= 2) { // highest span first
        const lo = spans[i], hi = spans[i + 1];
        const y = hi + 1; // first block above the carved span
        if (y > Math.min(topY - 1, cm.maxY) || y < minY) continue;
        if (hi - 1 < lo) continue; // needs two air cells under the ceiling
        if (!this.attachIds.has(this.naturalBlockAt(ctx, col, y, topY, topIds[j]))) continue;
        if (this.noise.hash2(x + y * 3, z - y * 5, 619) < cm.attachSkipChance) continue;
        const length = 1 + Math.floor(this.noise.hash2(x, z, 631 + y) * cm.maxLength);
        ok = this.fillBox(dimension, x, Math.max(lo, hi - length + 1), z, x, hi, z, this.id(cm.block)) && ok;
        break;
      }
    }
    return ok;
  }

  /** Is the surface block of the column carved away by a cave? */
  private carvedAt(cm: CaveMap, col: number, y: number): boolean {
    const spans = cm.spans[col];
    if (!spans) return false;
    for (let i = 0; i < spans.length; i += 2) if (spans[i] <= y && y <= spans[i + 1]) return true;
    return false;
  }

  /** Block that is at (column, y) once the base and the ores are written (a cell that is not carved). */
  private naturalBlockAt(ctx: ChunkCtx, col: number, y: number, topY: number, topId: string): string {
    const ore = this.oreAt(ctx, col, y);
    if (ore) return ore;
    const dirt = this.d.shape.dirtThickness;
    if (y > topY) return this.airId;
    if (y === topY) return topId;
    if (y >= topY - dirt) return this.rockIds.has(topId) ? topId : this.fillerId;
    return this.stoneId;
  }

  /** Ore at (column, y) of the chunk, if any (rare path: only the cave ceilings ask). */
  private oreAt(ctx: ChunkCtx, col: number, y: number): string | undefined {
    let set = ctx.oreSet;
    if (!set) {
      set = new Map<number, string>();
      for (let row = 0; row < CH; row++) {
        const list = ctx.oreRows[row];
        for (let i = 0; i < list.length; i += 3) set.set(this.colOf(ctx.rp, row, list[i]) * 256 + list[i + 1], this.oreIds[list[i + 2]]);
      }
      ctx.oreSet = set;
    }
    return set.get(col * 256 + y);
  }

  // =========================================================================
  // Lava pools (JSON: structures/lava_pool.json)
  // =========================================================================

  private lavaJitter(x: number, z: number, seed: number): number {
    return (this.noise.valueNoise(x * 0.38, z * 0.38, seed + 17) - 0.5) * 1.15 + (this.noise.hash2(x, z, seed + 9) - 0.5) * 0.52;
  }

  /** Lava spots whose CENTRE is in chunk (cx, cz): pure function of the seed and the shrines (cached). */
  private lavaSpotsFor(cx: number, cz: number): LavaSpot[] {
    const k = this.ckey(cx, cz);
    const hit = this.lavaSpotCache.get(k);
    if (hit) return hit;
    const ox = cx * CH, oz = cz * CH;
    const biome = this.biomeAt(ox + (CH >> 1), oz + (CH >> 1));
    const spots: LavaSpot[] = [];
    biome.features.forEach((f, i) => {
      if (f.type !== "lava_pool") return;
      if (this.noise.hash2(cx, cz, 821 + i * 7) <= 1 - f.chance) return;
      const x = ox + 1 + Math.floor(this.noise.hash2(cx, cz, 829 + i * 7) * Math.max(1, CH - 2));
      const z = oz + 4 + Math.floor(this.noise.hash2(cx, cz, 839 + i * 7) * Math.max(1, CH - 8));
      if (this.isNearShrine(x, z, f.minDistanceFromShrine)) return;
      spots.push({ x, z, seed: Math.floor(this.noise.hash2(cx, cz, 853 + i * 7) * 100000), structure: f.structure });
    });
    this.trim(this.lavaSpotCache, 1024);
    this.lavaSpotCache.set(k, spots);
    return spots;
  }

  /** Radius, pool level and validity of a lava spot, from the terrain shape only (no block reads). */
  private lavaInfo(spot: LavaSpot): LavaInfo | undefined {
    const key = spot.x + "," + spot.z + "," + spot.seed;
    const hit = this.lavaInfoCache.get(key);
    if (hit !== undefined) return hit ?? undefined;
    const info = this.computeLavaInfo(spot);
    this.trim(this.lavaInfoCache, 1024);
    this.lavaInfoCache.set(key, info ?? null);
    return info;
  }

  private computeLavaInfo(spot: LavaSpot): LavaInfo | undefined {
    const P = this.d.lavaPools[spot.structure];
    if (!P) return undefined;
    const { x: cx, z: cz, seed } = spot;
    const radius = P.radius.min + Math.floor(this.noise.hash2(cx, cz, seed + 1) * P.radius.variance);
    const stoneRadius = radius + P.stonePad, outerRadius = radius + P.outerPad;
    const reach = Math.ceil(outerRadius);
    if (this.riverNear(cx, cz, reach + 2)) return undefined; // lava never touches a river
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
    if (this.lavaNearCave(cx, cz, reach, poolY, maxY)) return undefined;
    return { spot, P, radius, stoneRadius, outerRadius, reach, poolY };
  }

  /**
   * True when any cave (sphere, surface opening or ravine) comes close to the pool area, so lava never sits next to a
   * cave and cannot flow into it. It reads the cave systems of the cave grid, which are a pure function of the seed.
   */
  private lavaNearCave(cx: number, cz: number, reach: number, poolY: number, topY: number): boolean {
    const c = this.d.caves;
    const pad = reach + 4;
    const gx0 = Math.floor((cx - pad - c.margin) / c.cellSize), gx1 = Math.floor((cx + pad + c.margin) / c.cellSize);
    const gz0 = Math.floor((cz - pad - c.margin) / c.cellSize), gz1 = Math.floor((cz + pad + c.margin) / c.cellSize);
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const sys = this.caveSystemAt(gx, gz);
        for (const sp of sys.spheres) {
          if (Math.hypot(sp.x - cx, sp.z - cz) > sp.r + pad) continue;
          if (sp.y + sp.r < poolY - 8 || sp.y - sp.r > topY + 3) continue;
          return true;
        }
        for (const op of sys.openings) {
          if (Math.hypot(op.x - cx, op.z - cz) <= op.length * 1.4 + op.topRadius + pad) return true;
        }
        for (const rv of sys.ravines) {
          if (Math.hypot(rv.x - cx, rv.z - cz) <= rv.length * 1.75 + rv.width + pad + 2) return true;
        }
      }
    }
    return false;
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

  /** Lava of ONE row, written in the same step as the row. `touched[j]` = the column was changed by a pool. */
  private applyLavaRow(dimension: Dimension, rp: RowPlan, ctx: ChunkCtx, row: number, touched: Uint8Array): boolean {
    let ok = true;
    const { ox, oz } = ctx;
    const fixed = rp.alongX ? oz + row : ox + row;
    for (const L of ctx.lava) {
      const c = rp.alongX ? L.spot.z : L.spot.x;
      if (Math.abs(fixed - c) > L.reach) continue;
      const along = rp.alongX ? L.spot.x : L.spot.z;
      const base = rp.alongX ? ox : oz;
      for (let j = 0; j < CH; j++) {
        if (Math.abs(base + j - along) > L.reach) continue;
        const x = this.rx(rp, ox, row, j), z = this.rz(rp, oz, row, j);
        const col = this.colOf(rp, row, j);
        const res = this.lavaColumn(dimension, L, x, z, ctx.h[col], ctx.bedTop[col]);
        if (res >= 0) touched[j] = 1;
        if (res === 0) ok = false;
      }
    }
    return ok;
  }

  /** Returns 1 = written, 0 = a write failed, -1 = column not part of the pool. */
  private lavaColumn(dimension: Dimension, L: LavaInfo, x: number, z: number, localTop: number, bedTop: number): number {
    const { P, poolY, radius, stoneRadius, spot } = L;
    const dx = x - spot.x, dz = z - spot.z;
    const d = Math.sqrt(dx * dx + dz * dz) + this.lavaJitter(x, z, spot.seed);
    if (d > stoneRadius) return -1;
    const liquid = this.id(P.blocks.liquid), rim = this.id(P.blocks.rim), air = this.id(P.blocks.air);
    const bedrockTop = this.floorY + bedTop;
    let ok = true;
    if (d <= radius - 0.12) {
      ok = this.fillColumnRun(dimension, x, z, poolY + 1, localTop + 2, air) && ok;
      if (poolY - 1 > bedrockTop) ok = this.setBlockType(dimension, { x, y: poolY - 1, z }, rim) && ok;
      ok = this.setBlockType(dimension, { x, y: poolY, z }, liquid) && ok;
    } else {
      ok = this.fillColumnRun(dimension, x, z, Math.max(poolY, bedrockTop + 1), localTop, rim) && ok;
      ok = this.fillColumnRun(dimension, x, z, localTop + 1, localTop + 2, air) && ok;
    }
    return ok ? 1 : 0;
  }

  // =========================================================================
  // Trees (JSON: structures/*.json) — calculated with the chunk, drawn by every chunk they touch
  // =========================================================================

  private isNearShrine(x: number, z: number, extra: number): boolean {
    return this.shrines.some((s) => Math.hypot(s.x - x, s.z - z) <= s.r + extra);
  }

  private isMountainGround(groundY: number): boolean {
    return this.d.mountains.enabled && groundY > this.d.shape.plainsMaxY;
  }

  /** Tree chance multiplier: low-frequency noise makes groves and clearings (1 when disabled). */
  private treeDensity(rule: BiomeJson["trees"][number], x: number, z: number): number {
    const v = rule.densityVariation ?? 0;
    if (v <= 0) return 1;
    const n = this.noise.valueNoise(x * (rule.densityNoiseScale ?? 0.025) + 311, z * (rule.densityNoiseScale ?? 0.025) - 97, 977);
    return this.clamp(1 - v + v * 1.7 * n, 0, 1.3);
  }

  /** One deterministic candidate per jittered cell; it depends only on world coordinates, never on the chunk. */
  private treeCandidate(rule: BiomeJson["trees"][number], gx: number, gz: number, cell: number): TreeCandidate | undefined {
    const x = gx * cell + Math.floor(this.noise.hash2(gx, gz, 221) * cell);
    const z = gz * cell + Math.floor(this.noise.hash2(gx, gz, 331) * cell);
    const mountain = this.isMountainGround(this.topYAt(x, z));
    const spawn = (mountain ? (rule.mountainSpawnChance ?? 0) : rule.spawnChance) * this.treeDensity(rule, x, z);
    if (spawn <= 0) return undefined;
    const roll = this.noise.hash2(x, z, 431);
    if (roll <= 1 - Math.min(1, spawn)) return undefined;
    if (this.isNearShrine(x, z, this.shrineDef().treeExclusionRadius)) return undefined;
    return { x, z, roll, prio: this.noise.hash2(gx, gz, 557), spacing: mountain ? (rule.mountainMinSpacingSq ?? rule.minSpacingSq) : rule.minSpacingSq };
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
        if (!blocked) {
          const v = rule.variants;
          const structure = v && v.length > 0 ? v[Math.floor(this.noise.hash2(c.x, c.z, 977) * v.length) % v.length] : rule.structure;
          out.push({ ...c, structure });
        }
      }
    }
    out.sort((a, b) => b.prio - a.prio);
    return out.map((c) => ({ x: c.x, z: c.z, seed: Math.floor(c.roll * 100000), structure: c.structure }));
  }

  /** Trees whose trunk is in chunk (cx, cz), before the placement rules (cached). */
  private treeSpotsOf(cx: number, cz: number): TreeSpot[] {
    const k = this.ckey(cx, cz);
    const hit = this.treeSpotCache.get(k);
    if (hit) return hit;
    const ox = cx * CH, oz = cz * CH;
    const biome = this.biomeAt(ox + (CH >> 1), oz + (CH >> 1));
    const spots: TreeSpot[] = [];
    for (const rule of biome.trees) spots.push(...this.planTrees(rule, ox, oz));
    // keep trees off the lava pools around this chunk (pools of the 8 neighbours reach into it)
    if (spots.length > 0) {
      const keepClear = this.lavaNear(cx, cz).map((l) => ({ x: l.spot.x, z: l.spot.z, r: l.outerRadius + 3 }));
      if (keepClear.length > 0) {
        for (let i = spots.length - 1; i >= 0; i--) {
          const t = spots[i];
          if (keepClear.some((c) => Math.hypot(c.x - t.x, c.z - t.z) < c.r)) spots.splice(i, 1);
        }
      }
    }
    this.trim(this.treeSpotCache, 1024);
    this.treeSpotCache.set(k, spots);
    return spots;
  }

  /** The ground under a spot accepts a tree (a surface block of the JSON list, no cave opening). Nothing else is checked: the game builds the tree. */
  private treeSiteOk(T: TreeJson, x: number, z: number): boolean {
    const groundY = this.topYAt(x, z);
    const mountain = this.isMountainGround(groundY);
    const m = mountain ? T.placement.mountain : undefined;
    if (mountain && !m) return false;
    if (m && groundY > m.maxY) return false;
    const ground = new Set((m ? m.groundBlocks : T.placement.groundBlocks).map((n) => this.id(n)));
    if (!ground.has(this.surfaceBlockFor(this.biomeAt(x, z), x, z, groundY))) return false;
    return this.caveHiAt(x, z) < groundY - 1; // a cave opening removed the surface
  }

  /** Spots of chunk (kx, kz) that accept a tree. Cached. */
  private ownSpots(kx: number, kz: number): TreeSpot[] {
    const k = this.ckey(kx, kz);
    const hit = this.siteCache.get(k);
    if (hit) return hit;
    const out = this.treeSpotsOf(kx, kz).filter((sp) => {
      const T = this.d.trees[sp.structure];
      return !!T && this.treeSiteOk(T, sp.x, sp.z);
    });
    this.trim(this.siteCache, 1024);
    this.siteCache.set(k, out);
    return out;
  }

  /** How many chunks around a chunk its trees can reach (from "reachBlocks" in the tree JSON, default 8 blocks). */
  private treeReachChunks(): number {
    if (this.treeReach >= 0) return this.treeReach;
    let r = 8;
    for (const T of Object.values(this.d.trees)) r = Math.max(r, T.reachBlocks ?? 8);
    this.treeReach = Math.max(1, Math.ceil(r / CH));
    return this.treeReach;
  }
  private treeReach = -1;
  /** Resolves a block permutation (states), or undefined when the game does not accept them. */
  private resolvePerm(typeId: string, states?: Record<string, string | number | boolean>): BlockPermutation | undefined {
    try { return BlockPermutation.resolve(typeId, states); } catch { return undefined; }
  }

  private setPerm(dimension: Dimension, x: number, y: number, z: number, typeId: string, states?: Record<string, string | number | boolean>): boolean {
    try {
      const b = dimension.getBlock({ x, y, z });
      if (!b) return false;
      const perm = states ? this.resolvePerm(typeId, states) : undefined;
      if (perm) b.setPermutation(perm); else b.setType(typeId);
      return true;
    } catch { return false; }
  }

  /**
   * Details after the game placed a tree: a creaking heart inside the trunk (the heart spawns the Creaking of the Pale
   * Garden) and pale hanging moss under the leaves. Positions only depend on the spot, the blocks are read from the tree.
   */
  private decorateTree(dimension: Dimension, spot: TreeSpot, T: TreeJson): void {
    const D = T.details;
    if (!D) return;
    const logId = this.id(T.blocks.log), leafId = this.id(T.blocks.leaves), mossId = this.id(T.blocks.hangingMoss), heartId = this.id(T.blocks.heart);
    const base = this.topYAt(spot.x, spot.z) + 1;
    const at = (x: number, y: number, z: number): string | undefined => this.blockTypeId(dimension, { x, y, z });
    const hs = (n: number): number => this.noise.hash3(spot.x, spot.z, n, 1301);

    const H = D.heart;
    if (H && hs(1) < H.chance) {
      // a trunk cell with logs above and below (the heart must be enclosed by logs); an existing heart is enough
      const cand: Vec3[] = [];
      let has = false;
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        for (let y = base + H.minHeight; y <= base + H.maxHeight; y++) {
          const t = at(spot.x + dx, y, spot.z + dz);
          if (t === heartId) has = true;
          if (t === logId && at(spot.x + dx, y - 1, spot.z + dz) === logId && at(spot.x + dx, y + 1, spot.z + dz) === logId) cand.push({ x: spot.x + dx, y, z: spot.z + dz });
        }
      }
      if (!has && cand.length > 0) {
        const c = cand[Math.floor(hs(2) * cand.length) % cand.length];
        this.setPerm(dimension, c.x, c.y, c.z, heartId, H.states);
      }
    }

    const M = D.moss;
    if (M) {
      for (let i = 0; i < M.columns; i++) {
        const x = spot.x + Math.round((hs(10 + i) * 2 - 1) * M.radius), z = spot.z + Math.round((hs(40 + i) * 2 - 1) * M.radius);
        // the lowest leaf of the column that has air under it
        let leafY = -1;
        for (let y = base + M.minHeight; y <= base + M.maxHeight; y++) {
          if (at(x, y, z) === leafId && at(x, y - 1, z) === this.airId) { leafY = y; break; }
        }
        if (leafY < 0) continue;
        const len = M.minLength + Math.floor(hs(70 + i) * (M.maxLength - M.minLength + 1));
        let n = 0;
        while (n < len && at(x, leafY - 1 - n, z) === this.airId) n++;
        for (let k = 0; k < n; k++) this.setPerm(dimension, x, leafY - 1 - k, z, mossId, { tip: k === n - 1 });
      }
    }
  }

  /** Feature ids that worked / failed (the game decides which names exist). */
  private featureOk = new Map<string, string>();
  private readonly featureBad = new Set<string>();

  /**
   * Places the tree of a spot with the GAME's own feature (`Dimension.placeFeature`): the game builds the whole tree.
   * "ok" = placed or nothing more to try; "wait" = a chunk it needs is not loaded yet.
   */
  private placeTree(dimension: Dimension, spot: TreeSpot): "placed" | "none" | "wait" {
    const T = this.d.trees[spot.structure];
    if (!T) return "none";
    const loc = { x: spot.x, y: this.topYAt(spot.x, spot.z) + 1, z: spot.z };
    // a tree that is already there (the chunk is being finished again) is not placed twice
    const logId = this.id(T.blocks.log);
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      if (this.blockTypeId(dimension, { x: loc.x + dx, y: loc.y, z: loc.z + dz }) === logId) return "none";
    }
    const known = this.featureOk.get(T.id);
    const list = known ? [known] : [T.feature, ...(T.fallbackFeatures ?? [])];
    let lastErr = "";
    for (const name of list) {
      if (this.featureBad.has(name)) continue;
      try {
        const placed = (dimension as unknown as { placeFeature(n: string, l: Vec3, t?: boolean): boolean }).placeFeature(name, loc, false);
        this.featureOk.set(T.id, name);
        if (placed !== false) this.decorateTree(dimension, spot, T);
        return placed === false ? "none" : "placed";
      } catch (err) {
        let msg = "";
        try { msg = String((err as { message?: unknown })?.message ?? err); } catch { msg = "unknown"; }
        if (/nloaded/i.test(msg) || /LocationInUnloadedChunk/i.test(String((err as { name?: unknown })?.name ?? ""))) return "wait";
        lastErr = msg;
        this.featureBad.add(name);
      }
    }
    if (!known) this.warnOnce("feature:" + T.id, `no tree feature of "${T.id}" could be placed (${lastErr}); set "feature" / "fallbackFeatures" in the tree JSON to a feature id that exists in your game`);
    return "none";
  }

  // =========================================================================
  // Chunk jobs
  // =========================================================================

  private chunkLoaded(dimension: Dimension, kx: number, kz: number): boolean {
    const loc = { x: kx * CH, y: this.floorY, z: kz * CH };
    const d = dimension as unknown as { isChunkLoaded?: (l: Vec3) => boolean };
    if (typeof d.isChunkLoaded === "function") {
      try { return !!d.isChunkLoaded(loc); } catch {}
    }
    return this.blockTypeId(dimension, loc) !== undefined;
  }

  /** The marker block written LAST proves that a chunk is complete (also what the previous version used for "detail done"). */
  /** "current" = built with this tree layout, "old" = built by an older layout / build, "none" = not built. */
  private markerState(dimension: Dimension, kx: number, kz: number): "none" | "old" | "pending" | "current" {
    const first = this.blockTypeId(dimension, { x: kx * CH, y: this.floorY - 1, z: kz * CH });
    if (!first || first === this.airId) return "none";
    const second = this.blockTypeId(dimension, { x: kx * CH + 1, y: this.floorY - 1, z: kz * CH });
    if (second === this.layoutBlock) return "current";
    return second === PENDING_BLOCK ? "pending" : "old";
  }

  /** The terrain of a chunk exists (current layout, or an old chunk that is never rebuilt) and the chunk is loaded. */
  private terrainReady(dimension: Dimension, kx: number, kz: number): boolean {
    if (!this.chunkLoaded(dimension, kx, kz)) return false;
    if (this.terrainBuilt.has(this.ckey(kx, kz))) return true;
    const st = this.markerState(dimension, kx, kz);
    return st === "pending" || st === "current" || (st === "old" && this.nearShrine(kx, kz));
  }

  /** The chunk touches a shrine: it is never rebuilt over (the platform and the portal stand on it). */
  private nearShrine(kx: number, kz: number): boolean {
    return this.isNearShrine(kx * CH + (CH >> 1), kz * CH + (CH >> 1), CH);
  }

  /** Removes the trees and plants of an older layout from the chunk (they are drawn again from the current layout). */
  private clearOldVegetation(dimension: Dimension, ctx: ChunkCtx): boolean {
    const ids = new Set<string>();
    for (const T of Object.values(this.d.trees)) {
      ids.add(this.id(T.blocks.log)); ids.add(this.id(T.blocks.leaves)); ids.add(this.id(T.blocks.hangingMoss)); ids.add(this.id(T.blocks.heart));
    }
    for (const list of this.plantsByBiome.values()) for (const p of list) ids.add(p.id);
    const opts: BlockFillOptions = { blockFilter: { includeTypes: [...ids] } };
    let lo = Infinity;
    for (let i = 0; i < ctx.h.length; i++) if (ctx.h[i] < lo) lo = ctx.h[i];
    let ok = true;
    // columns a river lowered: the old ground above the new surface goes away
    const dry = this.dryHeights.get(this.ckey(ctx.kx, ctx.kz));
    if (dry) {
      for (let i = 0; i < ctx.h.length; i++) {
        if (dry[i] > ctx.h[i]) ok = this.fillBox(dimension, ctx.ox + (i >> 4), ctx.h[i] + 1, ctx.oz + (i & 15), ctx.ox + (i >> 4), dry[i] + 1, ctx.oz + (i & 15), this.airId) && ok;
      }
    }
    const top = this.maxSurfaceY + 45;
    for (let y = Math.max(this.carveFloorY, lo - 2); y <= top; y += 120) {
      ok = this.fillBox(dimension, ctx.ox, y, ctx.oz, ctx.ox + CH - 1, Math.min(top, y + 119), ctx.oz + CH - 1, this.airId, opts) && ok;
    }
    return ok;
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

  /** Builds a loaded chunk completely, synchronously. False when the chunk is not loaded or a write failed. */
  ensureChunk(dimension: Dimension, kx: number, kz: number): boolean {
    const k = this.ckey(kx, kz);
    if (this.done.has(k)) return true;
    // the chunk that is being built by the queue is finished instead of starting a second build of it
    if (this.job && this.job.key === k) {
      const j = this.job;
      this.job = undefined;
      try { this.runToEnd(j.gen); } catch (err) { logError("chunk job", err); }
      return this.done.has(k) || this.terrainBuilt.has(k);
    }
    if (!this.chunkLoaded(dimension, kx, kz)) return false;
    this.runToEnd(this.chunkGen(dimension, kx, kz, this.defaultRows));
    return this.done.has(k) || this.terrainBuilt.has(k); // terrain exists; trees may still wait for neighbours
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
    return this.wanted.get(key)?.dir ?? { x: 0, z: 1 };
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
          const k = this.ckey(w.kx, w.kz);
          if (this.done.has(k) || (this.cooldown.get(k) ?? 0) > now) { list.next++; continue; }
          break;
        }
        if (list.next < list.jobs.length && list.jobs[list.next].prio < bestPrio) { best = list; bestPrio = list.jobs[list.next].prio; }
      }
      if (!best) return undefined;

      const w = best.jobs[best.next++];
      const key = this.ckey(w.kx, w.kz);
      if (!this.chunkLoaded(dimension, w.kx, w.kz)) { this.stats.skippedUnloaded++; this.cooldown.set(key, now + retry); continue; }
      return { key, gen: this.chunkGen(dimension, w.kx, w.kz, this.rowPlanNear(best.dir, best.pos, w.kx, w.kz)) };
    }
    return undefined;
  }

  /**
   * The whole build of one chunk, in steps (every `yield` is a point where the time budget of the tick is checked).
   * Rows first (nearest to the player first), then the trees, then the floor and the marker.
   */
  private *chunkGen(dimension: Dimension, kx: number, kz: number, rp: RowPlan): Generator<void, void, void> {
    const key = this.ckey(kx, kz);
    if (this.done.has(key)) return;
    const state = this.markerState(dimension, kx, kz);
    if (state === "current" || (state === "old" && this.nearShrine(kx, kz))) { this.done.add(key); this.stats.found++; return; }

    const ox = kx * CH, oz = kz * CH;
    let ok = true;
    // ---- terrain (once): rows, floor, then the "pending" marker ----
    if (state !== "pending") {
      const bed = this.bedGrid(kx, kz);
      const ctx: ChunkCtx = {
        kx, kz, ox, oz, h: this.heightGrid(kx, kz), bedTop: bed.top, bedBits: bed.bits,
        cave: this.caveMapOf(kx, kz), oreRows: [], lava: [], rp,
      };
      yield;
      if (state === "old") {
        const cleared = this.clearOldVegetation(dimension, ctx);
        yield;
        if (!cleared) { this.stats.failed++; this.cooldown.set(key, system.currentTick + this.d.throughput.retryTicks); return; }
      }
      ctx.lava = this.lavaNear(kx, kz);
      ctx.oreRows = yield* this.collectOres(ctx, rp);
      for (const i of rp.order) {
        ok = this.buildRow(dimension, rp, ctx, i);
        yield;
        if (!ok) break;
      }
      if (ok) ok = this.fillBox(dimension, ox, this.floorY, oz, ox + CH - 1, this.floorY, oz + CH - 1, this.bedrockId);
      if (ok) ok = this.setBlockType(dimension, { x: ox + 1, y: this.floorY - 1, z: oz }, PENDING_BLOCK);
      if (ok) ok = this.setBlockType(dimension, { x: ox, y: this.floorY - 1, z: oz }, this.bedrockId);
    }
    if (ok) this.terrainBuilt.add(key);

    // ---- trees: placed by the game, only when the terrain of every chunk they can reach exists ----
    let waiting = false;
    if (ok) {
      const n = this.treeReachChunks();
      for (let dz = -n; dz <= n && !waiting; dz++) {
        for (let dx = -n; dx <= n; dx++) if (!this.terrainReady(dimension, kx + dx, kz + dz)) { waiting = true; break; }
      }
      yield;
      if (!waiting) {
        for (const sp of this.ownSpots(kx, kz)) {
          const r = this.placeTree(dimension, sp);
          yield;
          if (r === "wait") { waiting = true; break; }
        }
      }
    }
    if (ok && waiting) {
      this.stats.waitingTrees++;
      this.cooldown.set(key, system.currentTick + TREE_WAIT_TICKS);
      return;
    }
    if (ok) ok = this.setBlockType(dimension, { x: ox + 1, y: this.floorY - 1, z: oz }, this.layoutBlock);

    if (ok) {
      this.done.add(key);
      this.terrainBuilt.delete(key);
      this.stats.built++;
      try { this.chunkHook?.(dimension, kx, kz); } catch {}
    } else {
      this.stats.failed++;
      if (!/nloaded/i.test(this.lastFillError)) this.warnOnce("fill", "a chunk could not be finished (" + this.lastFillError + "); it will be retried");
      this.cooldown.set(key, system.currentTick + this.d.throughput.retryTicks);
    }
  }

  private pruneSets(): void {
    if (this.done.size > 40000) this.done.clear();
    if (this.terrainBuilt.size > 4000) this.terrainBuilt.clear();
    if (this.cooldown.size > 4000) {
      const now = system.currentTick;
      for (const [k, t] of this.cooldown) if (t <= now) this.cooldown.delete(k);
    }
  }
}
