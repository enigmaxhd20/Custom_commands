import { system, world, type Block } from "@minecraft/server";
import { chunkReady } from "../mechanics/chunks";
import { blockState, offset, VECTOR } from "../core/geometry";
import type { Direction } from "../core/types";
import { primaryOf, slotsOf } from "./merged";
import { store } from "../core/store";
import type { BlockRecord } from "../core/types";

const STATE = "bs:comparator_signal";
const FACES_STATE = "bs:comparator_faces";
const INTERVAL_TICKS = 1;
const COMPARATOR_FACES: Direction[] = ["north", "south", "east", "west"];
const COMPARATOR_BLOCKS = new Set([
  "minecraft:comparator",
  "minecraft:unpowered_comparator",
  "minecraft:powered_comparator",
]);

function outputLevel(id: string): number | undefined {
  const slots = slotsOf(id);
  if (slots.length === 0) return undefined;

  let fullness = 0;
  let occupied = false;
  for (const { c, i } of slots) {
    const item = c.getItem(i);
    if (!item) continue;
    occupied = true;
    fullness += item.amount / item.maxAmount;
  }
  return occupied ? Math.floor((fullness / slots.length) * 14) + 1 : 0;
}

interface ComparatorRoutes {
  directFaces: number;
  solidFaceBit: number;
}

function comparatorRoutes(block: Block): ComparatorRoutes {
  let directFaces = 0;
  let solidFaceBit = 0;
  for (let index = 0; index < COMPARATOR_FACES.length; index++) {
    const face = COMPARATOR_FACES[index];
    const adjacent = block.dimension.getBlock(offset(block.location, VECTOR[face], 1));
    if (adjacent && COMPARATOR_BLOCKS.has(adjacent.typeId)) {
      directFaces |= 1 << index;
    } else if (solidFaceBit === 0 && adjacent?.isSolid) {
      const beyond = block.dimension.getBlock(offset(block.location, VECTOR[face], 2));
      if (beyond && COMPARATOR_BLOCKS.has(beyond.typeId)) solidFaceBit = 1 << index;
    }
  }
  return { directFaces, solidFaceBit };
}

function setOutput(block: Block, level: number, faces: number): void {
  const current = blockState(block, STATE);
  const currentFaces = blockState(block, FACES_STATE);
  if (current === level && currentFaces === faces) return;
  type NumericStatePermutation = {
    withState(name: string, value: number): NumericStatePermutation;
  };
  const permutation = block.permutation as unknown as NumericStatePermutation;
  block.setPermutation(
    permutation
      .withState(STATE, level)
      .withState(FACES_STATE, faces) as unknown as Block["permutation"],
  );
}

function update(records: BlockRecord[], level: number, outputAllFaces = false): void {
  for (const record of records) {
    const dimension = world.getDimension(record.dim);
    for (const part of record.parts) {
      const block = dimension.getBlock(part);
      if (!block) continue;
      const routes = outputAllFaces ? { directFaces: 15, solidFaceBit: 0 } : comparatorRoutes(block);
      setOutput(block, level, routes.directFaces | routes.solidFaceBit);
    }
  }
}

export function startComparator(): void {
  system.runInterval(() => {
    const done = new Set<string>();
    for (const [id, record] of store.entries()) {
      const primaryId = primaryOf(id);
      if (done.has(primaryId)) continue;
      done.add(primaryId);

      const primary = store.get(primaryId);
      if (!primary?.cfg.container) continue;
      const partner = primary.link ? store.get(primary.link.other) : undefined;
      const records = partner ? [primary, partner] : [primary];
      if (!records.every((entry) => entry.parts.every((part) => chunkReady(entry.dim, part)))) continue;

      if (primary.cfg.comparator === false && primary.cfg.redstone_output === false) {
        update(records, 0);
        continue;
      }

      const level = outputLevel(primaryId);
      if (level !== undefined) update(records, level, primary.cfg.redstone_output);
    }
  }, INTERVAL_TICKS);
}
