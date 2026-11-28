import type {
  Block,
  BlockPermutation,
  Dimension,
  Vector3,
} from '@minecraft/server';

export const DEV = false;

export type StateValue = string | number | boolean;

// Derived from the API so it works regardless of which state typings the module version exports.
export type StateName = Parameters<BlockPermutation['withState']>[0];
export type StateGetName = Parameters<BlockPermutation['getState']>[0];

export function add(v: Vector3, d: Vector3): Vector3 {
  return { x: v.x + d.x, y: v.y + d.y, z: v.z + d.z };
}

/** Returns a permutation with the state applied; on failure returns the original untouched. */
export function patchPermutation(
  perm: BlockPermutation,
  state: string,
  value: StateValue,
): BlockPermutation {
  try {
    return perm.withState(state as StateName, value);
  } catch {
    if (DEV)
      console.warn(
        `Voxen CG: failed setting "${perm.type.id}" state "${state}" = "${value}"`,
      );
    return perm;
  }
}

/**
 * Applies the given states to a block, but only calls setPermutation when something actually
 * changed. Rewriting an identical permutation still triggers a block update + network sync, which
 * is what made whole panes "flicker" whenever a neighbour was touched.
 */
export function applyStates(
  block: Block,
  states: Readonly<Record<string, StateValue>>,
): void {
  try {
    const current = block.permutation;
    let next = current;
    let changed = false;
    for (const name in states) {
      const value = states[name];
      if (current.getState(name as StateGetName) === value) continue;
      next = patchPermutation(next, name, value);
      changed = true;
    }
    if (changed) block.setPermutation(next);
  } catch {
    // Block was unloaded / replaced mid-update: nothing to do.
  }
}

const UNLOADED = 'minecraft:air';

/**
 * Memoised "what block type is at this position" lookup, shared by every solve of one refresh.
 * Block *types* never change while a refresh runs (only permutations do), so the cache is safe and
 * cuts the number of dimension.getBlock calls by roughly 3-5x compared to probing per solve.
 */
export class NeighbourProbe {
  private readonly ids = new Map<string, string>();

  constructor(readonly dimension: Dimension) {}

  at(x: number, y: number, z: number): string {
    const key = `${x},${y},${z}`;
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.dimension.getBlock({ x, y, z })?.typeId ?? UNLOADED;
      this.ids.set(key, id);
    }
    return id;
  }
}
