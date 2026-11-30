import type { Block, Vector3 } from "@minecraft/server";
import { isFullGlass, isGlass, isPaneGlass } from "./glass_registry";
import { NeighbourProbe, applyStates, type StateGetName } from "./util";

// ---------------------------------------------------------------------------------------------
// What a glass pane visually connects to
// ---------------------------------------------------------------------------------------------
// The old implementation matched a blacklist by *substring* ("bed" also matched "bedrock",
// "coral" matched "coral_block", "bamboo" matched "bamboo_planks"...) and did not know the newer
// plants (poppy, dandelion, leaf_litter, ...), so panes wrongly latched onto them.
// Now: whole-word patterns, an explicit "these ARE solid" exception list, and a per-type cache.

/** Ids (without namespace) that always connect, even though a pattern below would match them. */
const SOLID_EXCEPTIONS = new RegExp(
  "(^|_)coral_block$|mushroom_block$|mushroom_stem$|^sea_lantern$|^jack_o_lantern$|" +
  "^chain_command_block$|^dried_kelp_block$|^bamboo_(block|planks|mosaic)$|^stripped_bamboo_block$",
);

/** Whole-word (`_`-delimited) patterns of blocks that panes do NOT connect to. */
const NON_CONNECTING_WORDS: readonly string[] = [
  // technical / thin / partial blocks
  "air", "cave_air", "void_air",
  "anvil", "banner", "beacon", "bed", "bell", "brewing_stand", "button", "cake", "camera",
  "campfire", "candle", "carpet", "chain", "chest", "comparator", "conduit", "daylight_detector",
  "door", "trapdoor", "dragon_egg", "enchanting_table", "end_portal_frame", "end_rod", "fence",
  "frame", "grindstone", "hopper", "ladder", "lantern", "lectern", "lever", "light_block",
  "lightning_rod", "pointed_dripstone", "pressure_plate", "rail", "redstone_wire", "repeater",
  "scaffolding", "sculk_sensor", "shulker_box", "sign", "snow_layer", "mob_spawner", "stairs",
  "stonecutter_block", "torch", "tripwire", "turtle_egg", "skull", "web", "cobweb",
  "small_amethyst_bud", "medium_amethyst_bud", "large_amethyst_bud", "amethyst_cluster",
  // plants, flowers, leaf litter, ...
  "azalea", "bamboo", "bamboo_sapling", "beetroot", "big_dripleaf", "small_dripleaf_block",
  "cactus", "carrots", "chorus", "cocoa", "coral(?!_block)", "dead_?bush", "tallgrass", "double_plant",
  "flower", "wither_rose", "fungus", "glow_lichen", "hanging_roots", "roots", "kelp", "leaves\\d?",
  "waterlily", "mushroom(?!_block|_stem)", "nether_sprouts", "nether_wart", "potatoes", "reeds",
  "sapling", "sea_pickle", "seagrass", "spore_blossom", "sweet_berry_bush", "vines?", "wheat",
  // newer plants: every flower, grasses, leaf litter, ...
  "poppy", "dandelion", "allium", "azure_bluet", "\\w+_tulip", "oxeye_daisy", "cornflower",
  "lily_of_the_valley", "torchflower(_crop)?", "pitcher_(plant|crop)", "open_eyeblossom",
  "closed_eyeblossom", "eyeblossom", "sunflower", "lilac", "rose_bush", "peony", "red_flower",
  "yellow_flower", "pink_petals", "wildflowers", "leaf_litter", "cactus_flower", "firefly_bush",
  "bush", "short_grass", "tall_grass", "short_dry_grass", "tall_dry_grass", "fern", "large_fern",
  "frogspawn", "resin_clump", "pale_hanging_moss",
];

const NON_CONNECTING = new RegExp(`(^|_)(${NON_CONNECTING_WORDS.join("|")})(_|$)`);

const connectVerdict = new Map<string, boolean>();

function computeConnects(typeId: string): boolean {
  if (isFullGlass(typeId)) return true;

  const short = typeId.slice(typeId.indexOf(":") + 1);

  // Only a double slab is a full cube; a single slab is not.
  if (short.includes("slab")) return short.includes("double_");

  if (SOLID_EXCEPTIONS.test(short)) return true;
  return !NON_CONNECTING.test(short);
}

/** True when a pane should visually connect to a block of this type. Memoised per type id. */
export function paneConnectsTo(typeId: string): boolean {
  let verdict = connectVerdict.get(typeId);
  if (verdict === undefined) {
    verdict = computeConnects(typeId);
    connectVerdict.set(typeId, verdict);
  }
  return verdict;
}

/** Double-slab check shared with main.ts (placing a slab onto a slab does not fire a place event). */
export function isDoubleSlab(typeId: string): boolean {
  return typeId.includes("slab") && typeId.includes("double_");
}

// Offsets whose type is read by solvePane (symmetric, so it is also the set of panes to refresh).
const PANE_NEIGHBOURS: readonly Vector3[] = [
  { x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 },
  { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 },
  { x: 1, y: 1, z: 0 }, { x: 1, y: -1, z: 0 }, { x: -1, y: 1, z: 0 }, { x: -1, y: -1, z: 0 },
  { x: 0, y: 1, z: 1 }, { x: 0, y: 1, z: -1 }, { x: 0, y: -1, z: 1 }, { x: 0, y: -1, z: -1 },
];

export function solvePane(block: Block, probe: NeighbourProbe): void {
  const loc = block.location;
  const blockId = block.typeId;

  if (!isPaneGlass(blockId) || !block.permutation.getState("state:active" as StateGetName)) return;

  const solid = (dx: number, dy: number, dz: number): number =>
    paneConnectsTo(probe.at(loc.x + dx, loc.y + dy, loc.z + dz)) ? 1 : 0;

  // T = same pane at offset (1/0), N = not same pane (1/0)
  const T = (dx: number, dy: number, dz: number): number =>
    probe.at(loc.x + dx, loc.y + dy, loc.z + dz) === blockId ? 1 : 0;
  const N = (dx: number, dy: number, dz: number): number => 1 - T(dx, dy, dz);

  const solid_x = solid(1, 0, 0);
  const solid_z = solid(0, 0, 1);

  const solid_neg_x = solid(-1, 0, 0);
  const solid_neg_z = solid(0, 0, -1);

  // Same pane above / below counts as "stacked" only when it COVERS this pane's arms.
  // If the neighbour above is incomplete (has fewer arms) the top rim of the arms it does not
  // cover must stay visible, so this pane then behaves as if nothing was above it.
  // The rule is symmetric: for two stacked panes P (lower) and Q (upper), P hides its top iff
  // arms(Q) contains arms(P), and Q hides its bottom iff arms(P) contains arms(Q).
  const arms = [solid_neg_x, solid_neg_z, solid_x, solid_z];
  const covers = (dy: number): number => {
    if (!T(0, dy, 0)) return 0;
    const theirs = [solid(-1, dy, 0), solid(0, dy, -1), solid(1, dy, 0), solid(0, dy, 1)];
    return arms.every((mine, i) => !mine || theirs[i]) ? 1 : 0;
  };
  const y = covers(1);
  const neg_y = covers(-1);

  let dataA: number | undefined;
  let dataB: number | undefined;
  const dataC = 2 * y + neg_y;
  const horizontalPlane = `${solid_neg_x}${solid_neg_z}${solid_x}${solid_z}`;

  switch (horizontalPlane) {
    case "0000":
      switch (dataC) {
        case 0:
        case 1:
        case 2:
          dataB = 7;
          dataA = 1;
          break;
        case 3:
          dataB = 9;
          dataA = 1;
          break;
      }
      break;

    case "1100":
      dataB = 5 + (dataC === 3 ? 2 : 0);
      dataA = 2 * N(0, 0, -1) + N(-1, 0, 0) + 1;
      break;
    case "0110":
      dataB = 5 + (dataC === 3 ? 2 : 0);
      dataA = 2 * N(0, 0, -1) + N(1, 0, 0) + 5;
      break;
    case "0011":
      dataB = 5 + (dataC === 3 ? 2 : 0);
      dataA = 2 * N(0, 0, 1) + N(1, 0, 0) + 9;
      break;
    case "1001":
      dataB = 5 + (dataC === 3 ? 2 : 0);
      dataA = 2 * N(0, 0, 1) + N(-1, 0, 0) + 13;
      break;

    case "1101":
      dataB = 2;
      dataA = 8 * N(-1, 0, 0) + 2 * N(0, 0, -1) + N(0, 0, 1) + 1;
      break;
    case "0111":
      dataB = 2;
      dataA = 8 * N(1, 0, 0) + 2 * N(0, 0, -1) + N(0, 0, 1) + 5;
      break;
    case "1011":
      dataB = 3;
      dataA = 8 * N(0, 0, 1) + 2 * N(1, 0, 0) + N(-1, 0, 0) + 1;
      break;
    case "1110":
      dataB = 3;
      dataA = 8 * N(0, 0, -1) + 2 * N(1, 0, 0) + N(-1, 0, 0) + 5;
      break;

    case "1111":
      dataB = 1;
      dataA = 8 * N(0, 0, -1) + 4 * N(0, 0, 1) + 2 * N(1, 0, 0) + N(-1, 0, 0) + 1;
      break;

    default:
      switch (dataC) {
        case 0:
          switch (horizontalPlane) {
            case "1010":
              if (N(1, 0, 0) && N(-1, 0, 0)) {
                dataB = 7;
                dataA = 2;
              } else {
                dataB = 4;
                dataA = 2 * N(1, 0, 0) + N(-1, 0, 0) + 1;
              }
              break;
            case "0101":
              if (N(0, 0, 1) * N(0, 0, -1)) {
                dataB = 7;
                dataA = 3;
              } else {
                dataB = 4;
                dataA = 2 * N(0, 0, -1) + N(0, 0, 1) + 5;
              }
              break;

            case "1000":
              dataB = 6;
              dataA = 2 * T(-1, 0, 0) + N(-1, 0, 0);
              break;
            case "0100":
              dataB = 6;
              dataA = 4 * T(0, 0, -1) + 3 * N(0, 0, -1);
              break;
            case "0010":
              dataB = 6;
              dataA = 6 * T(1, 0, 0) + 5 * N(1, 0, 0);
              break;
            case "0001":
              dataB = 6;
              dataA = 8 * T(0, 0, 1) + 7 * N(0, 0, 1);
              break;
          }
          break;

        case 1:
          switch (horizontalPlane) {
            case "1010":
              switch (2 * N(1, 0, 0) + N(-1, 0, 0)) {
                case 0:
                  dataB = 4;
                  dataA = 2 * N(1, -1, 0) + N(-1, -1, 0) + 1;
                  break;
                case 1:
                  dataB = 4;
                  dataA = N(1, -1, 0) + 5;
                  break;
                case 2:
                  dataB = 4;
                  dataA = N(-1, -1, 0) + 7;
                  break;
                case 3:
                  dataB = 7;
                  dataA = 2;
                  break;
              }
              break;
            case "0101":
              switch (2 * N(0, 0, -1) + N(0, 0, 1)) {
                case 0:
                  dataB = 4;
                  dataA = 2 * N(0, -1, -1) + N(0, -1, 1) + 9;
                  break;
                case 1:
                  dataB = 4;
                  dataA = N(0, -1, -1) + 13;
                  break;
                case 2:
                  dataB = 4;
                  dataA = N(0, -1, 1) + 15;
                  break;
                case 3:
                  dataB = 7;
                  dataA = 3;
                  break;
              }
              break;

            case "1000":
              dataB = 6;
              dataA = T(-1, 0, 0) * (1 + N(-1, -1, 0)) + 3 * N(-1, 0, 0);
              break;
            case "0100":
              dataB = 6;
              dataA = T(0, 0, -1) * (4 + N(0, -1, -1)) + 6 * N(0, 0, -1);
              break;
            case "0010":
              dataB = 6;
              dataA = T(1, 0, 0) * (7 + N(1, -1, 0)) + 9 * N(1, 0, 0);
              break;
            case "0001":
              dataB = 6;
              dataA = T(0, 0, 1) * (10 + N(0, -1, 1)) + 12 * N(0, 0, 1);
              break;
          }
          break;

        case 2:
          switch (horizontalPlane) {
            case "1010":
              switch (2 * N(1, 0, 0) + N(-1, 0, 0)) {
                case 0:
                  dataB = 4;
                  dataA = 2 * N(1, 1, 0) + N(-1, 1, 0) + 1;
                  break;
                case 1:
                  dataB = 4;
                  dataA = N(1, 1, 0) + 5;
                  break;
                case 2:
                  dataB = 4;
                  dataA = N(-1, 1, 0) + 7;
                  break;
                case 3:
                  dataB = 7;
                  dataA = 2;
                  break;
              }
              break;
            case "0101":
              switch (2 * N(0, 0, -1) + N(0, 0, 1)) {
                case 0:
                  dataB = 4;
                  dataA = 2 * N(0, 1, -1) + N(0, 1, 1) + 9;
                  break;
                case 1:
                  dataB = 4;
                  dataA = N(0, 1, -1) + 13;
                  break;
                case 2:
                  dataB = 4;
                  dataA = N(0, 1, 1) + 15;
                  break;
                case 3:
                  dataB = 7;
                  dataA = 3;
                  break;
              }
              break;

            case "1000":
              dataB = 6;
              dataA = T(-1, 0, 0) * (1 + N(-1, 1, 0)) + 3 * N(-1, 0, 0);
              break;
            case "0100":
              dataB = 6;
              dataA = T(0, 0, -1) * (4 + N(0, 1, -1)) + 6 * N(0, 0, -1);
              break;
            case "0010":
              dataB = 6;
              dataA = T(1, 0, 0) * (7 + N(1, 1, 0)) + 9 * N(1, 0, 0);
              break;
            case "0001":
              dataB = 6;
              dataA = T(0, 0, 1) * (10 + N(0, 1, 1)) + 12 * N(0, 0, 1);
              break;
          }
          break;

        case 3:
          switch (horizontalPlane) {
            case "1010":
              switch (2 * N(1, 0, 0) + N(-1, 0, 0)) {
                case 0:
                  dataB = 4;
                  dataA = 8 * N(-1, -1, 0) + 4 * N(1, -1, 0) + 2 * N(1, 1, 0) + N(-1, 1, 0) + 1;
                  break;
                case 1:
                  dataB = 6;
                  dataA = 2 * N(1, 1, 0) + N(1, -1, 0) + 1;
                  break;
                case 2:
                  dataB = 6;
                  dataA = 2 * N(-1, 1, 0) + N(-1, -1, 0) + 5;
                  break;
                case 3:
                  dataB = 9;
                  dataA = 2;
                  break;
              }
              break;
            case "0101":
              switch (2 * N(0, 0, -1) + N(0, 0, 1)) {
                case 0:
                  dataB = 5;
                  dataA = 8 * N(0, -1, 1) + 4 * N(0, -1, -1) + 2 * N(0, 1, -1) + N(0, 1, 1) + 1;
                  break;
                case 1:
                  dataB = 6;
                  dataA = 2 * N(0, 1, -1) + N(0, -1, -1) + 9;
                  break;
                case 2:
                  dataB = 6;
                  dataA = 2 * N(0, 1, 1) + N(0, -1, 1) + 13;
                  break;
                case 3:
                  dataB = 9;
                  dataA = 3;
                  break;
              }
              break;

            case "1000":
              if (N(-1, 0, 0)) {
                dataB = 9;
                dataA = 4;
              } else {
                dataB = 8;
                dataA = 2 * N(-1, 1, 0) + N(-1, -1, 0) + 1;
              }
              break;
            case "0100":
              if (N(0, 0, -1)) {
                dataB = 9;
                dataA = 5;
              } else {
                dataB = 8;
                dataA = 2 * N(0, 1, -1) + N(0, -1, -1) + 5;
              }
              break;
            case "0010":
              if (N(1, 0, 0)) {
                dataB = 9;
                dataA = 6;
              } else {
                dataB = 8;
                dataA = 2 * N(1, 1, 0) + N(1, -1, 0) + 9;
              }
              break;
            case "0001":
              if (N(0, 0, 1)) {
                dataB = 9;
                dataA = 7;
              } else {
                dataB = 8;
                dataA = 2 * N(0, 1, 1) + N(0, -1, 1) + 13;
              }
              break;
          }
          break;
      }
  }

  if (dataA === undefined || dataB === undefined) return;
  applyStates(block, { "data:a": dataA, "data:b": dataB, "data:c": dataC });
}

/**
 * Re-solves `block` (if it is a pane) and every glass pane around it.
 * Pass the probe when several refreshes share one tick so block lookups are reused.
 */
export function refreshPaneAround(block: Block, probe: NeighbourProbe = new NeighbourProbe(block.dimension)): void {
  solvePane(block, probe);

  const { location: loc, dimension } = block;
  for (const off of PANE_NEIGHBOURS) {
    const x = loc.x + off.x, y = loc.y + off.y, z = loc.z + off.z;
    // Cheap pre-check on the cached type id before paying for a Block handle.
    if (!isGlass(probe.at(x, y, z))) continue;
    const neighbour = dimension.getBlock({ x, y, z });
    if (neighbour) solvePane(neighbour, probe);
  }
}
