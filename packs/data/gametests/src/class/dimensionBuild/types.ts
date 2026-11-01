// Data types. The JSON files live in src/dimension/data and are loaded by src/dimension/config.ts,
// which esbuild bundles into the script (Minecraft scripts cannot read files at runtime).
// Classes never import JSON; they receive the data through their constructors.

export interface Vec2 { x: number; z: number }
export interface Vec3 { x: number; y: number; z: number }
export interface CellCoords { cx: number; cz: number }
export interface StarterLanding { x: number; y: number; z: number; groundY: number }

// ---- blocks/palette.json ----
export interface PaletteJson { blocks: Record<string, string> }

// ---- blocks/ores.json ----
export interface NoiseRule { scale: number; offset: [number, number, number]; seed: number; threshold: number }
export interface OreRule { id: string; block: string; minY: number; maxBelowTop: number; noises: NoiseRule[] }
export interface OresJson { scanMaxY: number; rules: OreRule[] }

// ---- terrain/shape.json ----
export interface ShapeJson {
  baseY: number; plainsMinY: number; plainsMaxY: number;
  bedrockFloorY: number; bedrockLayers: number; bedrockChances: number[];
  dirtThickness: number;
  octaves: Array<{ scale: number; seed: number; amplitude: number }>;
  blocks: { air: string; bedrock: string; stone: string; filler: string };
}

// ---- terrain/mountains.json ----
export interface MountainsJson {
  enabled: boolean; height: number; coverage: number; blendWidth: number; frequency: number;
  regionOffset: [number, number]; regionSeed: number; ridgeSeed: number;
  ridgeFrequencyMul: number; ridgePower: number; baseBody: number;
  rough: Array<{ scale: number; seed: number; amplitude: number }>;
  clearCenter: Vec2; clearInner: number; clearOuter: number; extraHeadroom: number;
}

// ---- terrain/rivers.json ----
export interface RiversJson {
  enabled: boolean; waterBlock: string; bedBlock: string; waterLevel: number; depth: number;
  frequency: number; seed: number; halfWidth: number; bankWidth: number;
  warp: { scale: number; seed: number; amplitude: number };
  widthVariation: { scale: number; seed: number; amount: number };
  islands: { enabled: boolean; scale: number; seed: number; threshold: number; height: number };
  /** the rivers fade out where the ground is this many blocks above the water level (from) ... fully gone (to) */
  mountainFadeFrom: number; mountainFadeTo: number;
}

// ---- terrain/caves.json ----
export interface CavesJson {
  cellSize: number; margin: number; minStepLength: number; maxStepLength: number;
  branchChance: number; systemChance: number; extraSystemChance: number;
  surfaceSystemChance: number; surfaceOpeningChance: number; ravineChance: number;
  openingLengthMin: number; openingLengthMax: number;
  /** Deep systems (optional): long worms between the bedrock floor and `deepMaxY`, with no opening to the surface. */
  deepSystemChance?: number; deepExtraChance?: number; deepMaxY?: number;
  deepRadiusMin?: number; deepRadiusVariance?: number; deepLengthScale?: number;
  carvable: string[];
}

// ---- biomes/*.json ----
export interface BiomeJson {
  id: string;
  /** Optional. Biomes without a selection rule are the fallback; a lone biome needs none. */
  selection?: { scale: number; seed: number; min: number; max: number };
  surface: {
    rockBlock: string; rockLineY: number; rockBlendBlocks: number;
    primary: string; secondary: string; primaryChance: number;
  };
  decoration: {
    surfaceChance: number;
    plants: Array<{ block: string; above: number }>;
    ceilingMoss: {
      block: string; columnSkipChance: number; attachSkipChance: number;
      maxY: number; maxLength: number; attachBlocks: string[];
    };
  };
  trees: Array<{
    structure: string; /** optional models: one of them is chosen per tree (fixed shape each) */ variants?: string[]; slotStart: number; slotStep: number; spawnChance: number; minSpacingSq: number;
    /** Spawn chance on mountain terrain (surface above the plains). 0/absent = no trees on mountains. */
    mountainSpawnChance?: number;
    mountainMinSpacingSq?: number;
    /** 0..1: how much groves/clearings vary the density (0/absent = uniform). */
    densityVariation?: number;
    /** Frequency of the grove noise (default 0.025). */
    densityNoiseScale?: number;
  }>;
  features: Array<{ type: "lava_pool"; structure: string; chance: number; minDistanceFromShrine: number }>;
}

// ---- structures/*.json ----
export interface TreeJson {
  id: string;
  /**
   * The tree is built by the GAME: `Dimension.placeFeature(feature, ...)`. `fallbackFeatures` are tried in order when the
   * name is not known to the game (the first one that works is remembered).
   */
  feature: string;
  fallbackFeatures?: string[];
  /** Blocks of the tree, only used to remove the trees of an older layout from a chunk that is rebuilt. */
  blocks: { log: string; leaves: string; heart: string; hangingMoss: string };
  placement: {
    /** surface blocks a tree may grow on */
    groundBlocks: string[];
    /** when the ground is on a mountain (surface above shape.plainsMaxY); without this key no tree grows there */
    mountain?: { groundBlocks: string[]; maxY: number };
  };
  /** Extra detail added after the game placed the tree (all optional). */
  details?: {
    /** creaking heart inside the trunk: the block that spawns the Creaking of the Pale Garden */
    heart?: { chance: number; minHeight: number; maxHeight: number; states?: Record<string, string | number | boolean> };
    /** pale hanging moss ("vines") under the leaves */
    moss?: { columns: number; radius: number; minHeight: number; maxHeight: number; minLength: number; maxLength: number };
  };
  /** how far (blocks) the game's tree can reach from the trunk spot: neighbouring terrain within this reach is built first (default 8) */
  reachBlocks?: number;
}

export interface LavaPoolJson {
  id: string;
  blocks: { liquid: string; rim: string; air: string };
  radius: { min: number; variance: number };
  stonePad: number; outerPad: number; maxSlope: number;
  surfaceBlocks: string[];
}

export interface ShrineJson {
  id: string; radius: number; clearHeight: number; teleportBufferY: number;
  reuseDistance: number; treeExclusionRadius: number;
  blocks: { floor: string; fence: string; air: string };
}

// ---- world/*.json ----
export interface GridJson { reverseRows: boolean; rowAxis: "x" | "z" | "view" }

export interface ThroughputJson {
  tickBudgetMs: number; loadingBudgetMs: number; rowsPerTick: number; loadingRowsPerTick: number; scanIntervalTicks: number;
  defaultRenderChunks: number; minRenderChunks: number; maxRenderChunks: number;
  terrainMarginChunks: number; maxTerrainChunks: number;
  safetyChunks: number; safetyMaxChunks: number; preloadRadiusBlocks: number;
  arriveRadiusBlocks: number; syncBudgetMs: number; retryTicks: number;
  /** Idle building (player standing still): ticks without moving before it starts, and its bigger budgets. Optional. */
  idleDelayTicks?: number; idleBudgetMs?: number; idleRowsPerTick?: number;
}

export interface DimensionJson {
  id: string; shrine: string; fogId: string; fogLayerId: string;
  returnPropertyKey: string; gameModePropertyKey: string; shrinesPropertyKey: string;
  /** OPTIONAL display name used in chat messages / logs (default: derived from `id`). */
  name?: string;
  /** OPTIONAL prefix of the /scriptevent commands, e.g. "paleforest:" -> paleforest:enter (default: "<id with : replaced by _>_"). */
  commandPrefix?: string;
}

/** src/dimension/data/world/fog.json — fog layer and biome colour, passed to Ambience by the dimension script. */
export interface FogJson {
  enabled: boolean; ids: string[]; layerId: string; refreshTicks: number;
  biome: { enabled: boolean; id: string; minY: number; maxY: number };
}

/** src/dimension/data/world/music.json — passed to Ambience by the dimension script. */
export interface MusicJson {
  enabled: boolean; trackId: string; loop: boolean; fade: number; volume: number;
  /** "loop" (default): `trackId`, repeating if `loop`. "playlist": `tracks` one after another. */
  mode?: "loop" | "playlist"; tracks?: string[]; shuffle?: boolean; playlistRepeats?: number;
  stopDelayTicks: number; primaryDelayTicks: number; fallbackDelayTicks: number;
}

export interface TimeJson {
  /**
   * OPTIONAL (default true). false = no custom time at all: the dimension simply uses the world's default time and day
   * cycle (nothing is set, frozen or restored; the clock, cycle and fallback options below are ignored).
   */
  customTime?: boolean;
  useWorldClock: boolean; clockId: string;
  /**
   * OPTIONAL fixed start time. When absent (the default) there is no preset time: the first time anybody enters, the
   * dimension starts from the Overworld's time of that moment and then flows on its own.
   */
  timeTicks?: number;
  fallbackToGlobalTime: boolean;
  /**
   * The dimension's OWN day/night cycle, separate from the Overworld: it advances only while somebody is inside,
   * is saved in the world and never touches the Overworld time (that one is restored when the dimension empties).
   * `speed` 1 = normal speed. enabled=false keeps the time frozen at the start time.
   */
  cycle?: { enabled: boolean; dayLengthTicks?: number; speed?: number; persistKey?: string };
}

/** src/dimension/data/world/loading.json — the black-screen hold while the player arrives. */
export interface LoadingJson {
  /** Minimum time the screen stays black after arriving (ticks). */
  minHoldTicks: number;
  /** The hold ends when the terrain queue is empty or after this many ticks. */
  maxHoldTicks: number;
  progressIntervalTicks: number;
  loadingScreen: {
    fade: boolean;
    color: { red: number; green: number; blue: number };
    /** Practically infinite: the black screen stays until the arrival is ready. */
    holdSeconds: number;
    /** The fade is re-sent this often so the screen stays black across the dimension change. */
    refreshTicks: number;
    fadeOutSeconds: number;
  };
}

export interface SeedJson { useWorldSeed: boolean; manualSeed: number | string | null; overrideKey: string; autoKey: string }

export interface MobsJson {
  warden: {
    checkIntervalTicks: number; spawnChance: number; minSpawnDistance: number;
    maxSpawnDistance: number; existingRadius: number; spawnAttempts: number;
  };
  creakingTrialKey: { dropChance: number; entityCooldownTicks: number };
}

export interface EntryTrigger {
  enabled: boolean; direction: "enter" | "exit" | "both"; kind: "block" | "item";
  blocks?: string[]; item?: string; consumeItem?: boolean; sneak?: boolean; sound?: boolean;

}
/** src/dimension/data/world/portal.json — the portal block (see PortalManager). */
export interface PortalJson {
  enabled: boolean;
  /** portal block id */
  block: string;
  /** frame block id (nether-portal shape) */
  frame: string;
  /** interior size in blocks (a nether portal is 2 x 3) */
  width: number; height: number;
  /** smallest frame interior that can be lit (default = width x height); no fixed size: any bigger rectangle works up to the maximum (default 32) */
  minWidth?: number; minHeight?: number; maxWidth?: number; maxHeight?: number;
  /** ticks the player must stay inside the portal block */
  stayTicks: number;
  sound?: string;
  particle?: string; particlesPerStep?: number;
  /** camera shake while waiting inside the portal (intensity grows from start to end) */
  shake: { enabled: boolean; type: "positional" | "rotational"; startIntensity: number; endIntensity: number; intervalTicks: number };
  /** entities that touch a portal: how many are sent per tick, how long a trip waits for the other side, how long the other side stays loaded after the last entity */
  entities?: { maxPerTick?: number; waitTicks?: number; keepTicks?: number };
  /** flint and steel on a complete frame lights it; sounds of lighting / breaking */
  ignite?: { enabled?: boolean; item?: string; sound?: string; breakSound?: string };
  /** where the portal of a shrine stands, relative to the shrine centre (first interior column, plane row) */
  shrine: { dx: number; dz: number };
  /** Overworld end: an existing portal within the radius is used, otherwise one is created */
  overworld: { createIfMissing: boolean; searchRadius: number; searchHeight: number };
}

export interface EntryTriggersJson { enabled: boolean; commandsEnabled: boolean; triggers: EntryTrigger[] }

// ---- aggregated data handed to the class ----
export interface TerrainData {
  palette: PaletteJson;
  ores: OresJson;
  shape: ShapeJson;
  mountains: MountainsJson;
  rivers: RiversJson;
  caves: CavesJson;
  biomes: BiomeJson[];
  trees: Record<string, TreeJson>;
  lavaPools: Record<string, LavaPoolJson>;
  shrines: Record<string, ShrineJson>;
  grid: GridJson;
  throughput: ThroughputJson;
}
