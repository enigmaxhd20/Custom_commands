import type { Block, Vector3 } from "@minecraft/server";
import type { Config, Direction } from "./types";

export const VECTOR: Record<Direction, Vector3> = {
  up: { x: 0, y: 1, z: 0 }, down: { x: 0, y: -1, z: 0 },
  north: { x: 0, y: 0, z: -1 }, south: { x: 0, y: 0, z: 1 },
  east: { x: 1, y: 0, z: 0 }, west: { x: -1, y: 0, z: 0 },
};

export const offset = (p: Vector3, d: Vector3, n: number): Vector3 =>
  ({ x: p.x + d.x * n, y: p.y + d.y * n, z: p.z + d.z * n });

export const keyOf = (dim: string, p: Vector3): string => `${dim}|${p.x},${p.y},${p.z}`;

export const blockState = (block: Block, name: string): unknown =>
  (block.permutation.getState as (n: string) => unknown).call(block.permutation, name);

/**
 * Finds the position of every part starting from any one of them.
 * On horizontal multi-blocks the game may replace the direction with the
 * player's facing, so every horizontal direction is tested.
 */
export function resolveParts(block: Block, cfg: Config): Vector3[] | undefined {
  if (cfg.parts === 1) return [block.location];
  const index = Number(blockState(block, "minecraft:multi_block_part") ?? 0);
  const vertical = cfg.direction === "up" || cfg.direction === "down";
  const facing = blockState(block, "minecraft:cardinal_direction") as Direction | undefined;
  const candidates: Direction[] = vertical
    ? [cfg.direction]
    : [...new Set<Direction>([facing ?? cfg.direction, cfg.direction, "north", "south", "east", "west"])];

  for (const d of candidates) {
    const base = offset(block.location, VECTOR[d], -index);
    const parts = Array.from({ length: cfg.parts }, (_, i) => offset(base, VECTOR[d], i));
    const matches = parts.every((p, i) => {
      const b = block.dimension.getBlock(p);
      return b?.typeId === block.typeId && Number(blockState(b, "minecraft:multi_block_part")) === i;
    });
    if (matches) return parts;
  }
  return undefined;
}
