import { system, world, type Block } from "@minecraft/server";
import { chunkReady } from "../mechanics/chunks";
import { blockState } from "../core/geometry";
import { primaryOf, slotsOf } from "./merged";
import { store } from "../core/store";
import type { BlockRecord } from "../core/types";

const STATE = "bs:comparator_signal";
const INTERVAL_TICKS = 1;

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

function setOutput(block: Block, level: number): void {
  const current = blockState(block, STATE);
  if (typeof current !== "number" || current === level) return;
  const permutation = block.permutation as unknown as {
    withState(name: string, value: number): Block["permutation"];
  };
  block.setPermutation(permutation.withState(STATE, level));
}

function update(records: BlockRecord[], level: number): void {
  for (const record of records) {
    const dimension = world.getDimension(record.dim);
    for (const part of record.parts) {
      const block = dimension.getBlock(part);
      if (block) setOutput(block, level);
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

      if (primary.cfg.comparator === false) {
        update(records, 0);
        continue;
      }

      const level = outputLevel(primaryId);
      if (level !== undefined) update(records, level);
    }
  }, INTERVAL_TICKS);
}
