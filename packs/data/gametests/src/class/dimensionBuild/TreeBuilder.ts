import type { BlockFillOptions, BlockPermutation } from "@minecraft/server";
import type { TreeJson } from "./types";

// ===========================================================================
// TreeBuilder — turns a tree JSON (structures/*.json) into a BLUEPRINT: an ordered list of box fills.
//
//  • It is a pure calculation: nothing is read from or written to the world, so the same position and seed always give
//    the same tree, whatever the load order of the chunks is.
//  • The generator calculates the blueprint together with the chunk and every chunk draws ONLY the part of each tree
//    that lies inside it (the boxes are clipped to the chunk). A tree is therefore never half built and nothing has to
//    be queued, audited or repaired afterwards.
//  • Every fill only replaces what the JSON allows (air, leaves, moss, ...), so the fills of different trees can be
//    applied in any order and give the same blocks.
//  • Everything about the shape comes from the JSON: trunk width/height/bend, spire, creaking heart, canopy layers and
//    hanging moss. A different tree is a different JSON, no code change.
// ===========================================================================

export interface TreeEnv {
  id(name: string): string;
  perm(typeId: string, states: Record<string, string | number | boolean>): BlockPermutation | undefined;
  hash2(x: number, z: number, seed: number): number;
  airId: string;
}

/** One box fill. `only` = block ids that may be replaced (undefined = replace anything). */
export interface TreeOp {
  x1: number; y1: number; z1: number; x2: number; y2: number; z2: number;
  block: string | BlockPermutation;
  /** ready-made fill options for `only` (created once, reused by every chunk that draws this tree) */
  filter?: BlockFillOptions;
}

export interface TreeShape { trunkHeight: number; shiftX: number; shiftZ: number; shiftStartY: number; width: number }

export interface TreeBlueprint {
  ops: TreeOp[];
  /** bounds in blocks (inclusive) of everything the tree writes */
  x0: number; x1: number; z0: number; z1: number;
}

export class TreeBuilder {
  constructor(private readonly env: TreeEnv) {}

  /** Trunk width in blocks (JSON trunk.width, any size >= 1, default 2). */
  width(T: TreeJson): number { const w = Math.floor(Number((T.trunk as { width?: number }).width ?? 2)); return w >= 1 ? w : 2; }
  /** Offset from the trunk corner to the trunk centre. */
  private half(w: number): number { return w >> 1; }

  shape(T: TreeJson, x: number, z: number, seed: number): TreeShape {
    const h = this.env.hash2;
    const trunkHeight = T.trunk.baseHeight + Math.floor(h(x, z, seed) * T.trunk.heightVariance);
    const shifts = T.trunk.shifts;
    const [shiftX, shiftZ] = shifts[Math.floor(h(x + 9, z - 4, seed + 91) * shifts.length)] ?? [0, 0];
    const shiftStartY = trunkHeight - (T.trunk.shiftStartFromTop.min + Math.floor(h(x, z, seed + 37) * T.trunk.shiftStartFromTop.variance));
    return { trunkHeight, shiftX, shiftZ, shiftStartY, width: this.width(T) };
  }

  /** Lowest canopy y of every column the canopy covers at full radius (for the "canopy must fit" rule). */
  footprint(T: TreeJson, x: number, groundY: number, z: number, seed: number): Array<{ x: number; z: number; y: number }> {
    const sh = this.shape(T, x, z, seed);
    const cx = x + sh.shiftX + this.half(sh.width), cz = z + sh.shiftZ + this.half(sh.width), cy = groundY + sh.trunkHeight;
    const lowest = new Map<number, { x: number; z: number; y: number }>();
    for (const layer of T.canopy.layers) {
      const y = cy + layer.yOffset;
      for (let dx = -layer.radius; dx <= layer.radius; dx++) {
        for (let dz = -layer.radius; dz <= layer.radius; dz++) {
          const k = (dx + 4096) * 8192 + (dz + 4096);
          const cur = lowest.get(k);
          if (!cur || y < cur.y) lowest.set(k, { x: cx + dx, z: cz + dz, y });
        }
      }
    }
    return [...lowest.values()];
  }

  plan(T: TreeJson, x: number, groundY: number, z: number, seed: number): TreeBlueprint {
    const env = this.env;
    const h = env.hash2;
    const logId = env.id(T.blocks.log), leavesId = env.id(T.blocks.leaves), mossId = env.id(T.blocks.hangingMoss);
    const logB: string | BlockPermutation = env.perm(logId, T.states.log) ?? logId;
    const leavesB: string | BlockPermutation = env.perm(leavesId, T.states.leaves) ?? leavesId;
    // ground cover (carpet, flowers) never stops a tree block: the tree replaces it
    const soft = [env.airId, leavesId, mossId, env.id("paleCarpet"), env.id("closedEyeblossom"), env.id("openEyeblossom")];
    const softOpts: BlockFillOptions = { blockFilter: { includeTypes: soft } };
    const airOnly: BlockFillOptions = { blockFilter: { includeTypes: [env.airId] } };
    const ops: TreeOp[] = [];
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    const fill = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, block: string | BlockPermutation, filter?: BlockFillOptions): void => {
      if (by < ay || bx < ax || bz < az) return;
      ops.push({ x1: ax, y1: ay, z1: az, x2: bx, y2: by, z2: bz, block, filter });
      if (ax < x0) x0 = ax;
      if (bx > x1) x1 = bx;
      if (az < z0) z0 = az;
      if (bz > z1) z1 = bz;
    };

    const sh = this.shape(T, x, z, seed);
    const w = sh.width;
    const { trunkHeight, shiftX, shiftZ, shiftStartY } = sh;
    const hasShift = shiftX !== 0 || shiftZ !== 0;

    // base: the ground cells become log; whatever grows on them (carpet, flowers) is cleared
    fill(x, groundY, z, x + w - 1, groundY, z + w - 1, logB);
    const clearIds = T.blocks.clearOnTrunkBase.map((n) => env.id(n));
    if (clearIds.length > 0) fill(x, groundY + 1, z, x + w - 1, groundY + 1, z + w - 1, env.airId, { blockFilter: { includeTypes: clearIds } });

    // trunk: straight part, then the (optionally bent) upper part
    fill(x, groundY + 1, z, x + w - 1, groundY + Math.min(trunkHeight, hasShift ? shiftStartY : shiftStartY - 1), z + w - 1, logB, softOpts);
    const sx = x + shiftX, sz = z + shiftZ;
    fill(sx, groundY + Math.max(1, shiftStartY), sz, sx + w - 1, groundY + trunkHeight, sz + w - 1, logB, softOpts);

    // spire on one corner of the top
    if (h(x - 3, z + 7, seed + 111) > 1 - T.spire.chance) {
      const k = Math.floor(h(x + 5, z + 11, seed + 144) * w * w) % (w * w);
      const px = sx + (k % w), pz = sz + Math.floor(k / w);
      const spireH = T.spire.minHeight + Math.floor(h(x - 2, z - 8, seed + 173) * T.spire.heightVariance);
      fill(px, groundY + trunkHeight - 1, pz, px, groundY + trunkHeight - 1 + spireH - 1, pz, logB, softOpts);
    }

    // creaking heart inside the trunk, with logs around it
    if (h(x, z, seed + 801) >= 1 - T.creakingHeart.chance) {
      const level = Math.max(groundY + T.creakingHeart.minLevelAboveGround, groundY + trunkHeight - T.creakingHeart.offsetFromTop);
      const use = level - groundY >= shiftStartY;
      const bx = x + (use ? shiftX : 0), bz = z + (use ? shiftZ : 0);
      const k = Math.floor(h(x + level, z - level, seed + 807) * w * w) % (w * w);
      const hx = bx + (k % w), hz = bz + Math.floor(k / w);
      fill(hx, level, hz, hx, level, hz, env.id(T.blocks.heart));
      for (const [ox, oz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) fill(hx + ox, level, hz + oz, hx + ox, level, hz + oz, logB, softOpts);
    }

    // canopy: interior = ONE fill per layer, edge ring = straight runs with random gaps
    const cx = x + shiftX + this.half(w), cz = z + shiftZ + this.half(w), cy = groundY + trunkHeight;
    const lows = new Map<number, number>();
    const lowKey = (px: number, pz: number): number => (px + 4194304) * 8388608 + (pz + 4194304);
    T.canopy.layers.forEach((layer, idx) => {
      const y = cy + layer.yOffset, radius = layer.radius, lseed = seed + idx + 1;
      const note = (ax: number, az: number, bx: number, bz: number): void => {
        for (let px = ax; px <= bx; px++) for (let pz = az; pz <= bz; pz++) {
          const key = lowKey(px, pz), cur = lows.get(key);
          if (cur === undefined || y < cur) lows.set(key, y);
        }
      };
      const inner = radius - 1;
      if (inner >= 0) { fill(cx - inner, y, cz - inner, cx + inner, y, cz + inner, leavesB, softOpts); note(cx - inner, cz - inner, cx + inner, cz + inner); }
      if (radius <= 0) return;
      const keep = (px: number, pz: number): boolean => {
        const dx = Math.abs(px - cx), dz = Math.abs(pz - cz);
        if (!layer.corners && dx === radius && dz === radius && h(px, pz, lseed) < T.canopy.cornerSkipChance) return false;
        return h(px + layer.yOffset, pz - layer.yOffset, lseed + 13) >= T.canopy.edgeSkipChance;
      };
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
            if (alongX) { fill(start, y, fixed, v - 1, y, fixed, leavesB, softOpts); note(start, fixed, v - 1, fixed); }
            else { fill(fixed, y, start, fixed, y, v - 1, leavesB, softOpts); note(fixed, start, fixed, v - 1); }
            start = Number.NaN;
          }
        }
      }
    });

    // hanging moss under the lowest leaf of a column, only into air
    const hm = T.hangingMoss;
    for (let dx = -hm.radius; dx <= hm.radius; dx++) {
      for (let dz = -hm.radius; dz <= hm.radius; dz++) {
        const edge = Math.max(Math.abs(dx), Math.abs(dz));
        if (edge < hm.minEdge || edge > hm.radius) continue;
        const skip = edge <= hm.innerMaxEdge ? hm.innerSkip : hm.outerSkip;
        if (h(cx + dx, cz + dz, seed + 240) <= skip) continue;
        const mx = cx + dx, mz = cz + dz;
        const lowest = lows.get(lowKey(mx, mz));
        if (lowest === undefined || lowest < cy - hm.scanBelow || lowest > cy + hm.scanAbove) continue;
        const length = 1 + Math.floor(h(mx, mz, seed + 260) * hm.maxLength);
        fill(mx, lowest - length, mz, mx, lowest - 1, mz, mossId, airOnly);
      }
    }

    return { ops, x0, x1, z0, z1 };
  }
}
