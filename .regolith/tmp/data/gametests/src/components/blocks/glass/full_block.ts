import type { Block, Vector3 } from '@minecraft/server';
import { NeighbourProbe, applyStates } from './util';

/**
 * Which of the 18 surrounding positions hold the *same* block type (1) or not (0).
 * Axis convention: east = +x, up = +y, south = +z. Compound names are the diagonals.
 */
export interface FullNeighbours {
  east: number;
  west: number;
  up: number;
  down: number;
  south: number;
  north: number;
  eastUp: number;
  westUp: number;
  eastDown: number;
  westDown: number;
  eastSouth: number;
  westSouth: number;
  eastNorth: number;
  westNorth: number;
  upSouth: number;
  downSouth: number;
  upNorth: number;
  downNorth: number;
}

export interface FullState {
  a: number;
  b: number;
  c: number;
}

const not = (v: number): number => (v === 0 ? 1 : 0);

/**
 * Pure solver: neighbour pattern -> data:a / data:b / data:c of a full glass block.
 * (Same decision tree as the original minified `solve`, only readable and side-effect free.)
 * Later branches intentionally override earlier ones, exactly like the original sequence did.
 */
export function resolveFullBlock(nb: FullNeighbours): FullState {
  const {
    east,
    west,
    up,
    down,
    south,
    north,
    eastUp,
    westUp,
    eastDown,
    westDown,
    eastSouth,
    westSouth,
    eastNorth,
    westNorth,
    upSouth,
    downSouth,
    upNorth,
    downNorth,
  } = nb;

  const s: FullState = { a: 2 * north + south + 1, b: 16, c: 1 };

  const openCount = not(up) + not(east) + not(down) + not(west); // horizontal+vertical open sides
  const closedCount = up + east + down + west;

  // --- wall on the south side only -------------------------------------------------------
  if (openCount === 2 && up !== down && not(north) && south) {
    s.b =
      2 +
      Number(
        (not(east) && not(up) && not(westDown)) ||
          (not(east) && not(down) && not(westUp)) ||
          (not(west) && not(down) && not(eastUp)) ||
          (not(west) && not(up) && not(eastDown)),
      );
    s.c = 1;
    if (not(east) && not(up)) s.a = 8 * not(downSouth) + 4 * not(westSouth) + 1;
    if (not(east) && not(down)) s.a = 8 * not(westSouth) + 4 * not(upSouth) + 2;
    if (not(west) && not(down)) s.a = 8 * not(upSouth) + 4 * not(eastSouth) + 3;
    if (not(west) && not(up)) s.a = 8 * not(eastSouth) + 4 * not(downSouth) + 4;
  }

  if (up + down !== east + west && south && not(north)) {
    s.b = 4;
    s.c = 1;
    if (not(up) && down) s.a = 1 + 4 * not(downSouth);
    if (not(east) && west) s.a = 2 + 4 * not(westSouth);
    if (not(down) && up) s.a = 3 + 4 * not(upSouth);
    if (not(west) && east) s.a = 4 + 4 * not(eastSouth);
    if (up && down) s.a = 9 + 2 * not(downSouth) + not(upSouth);
    if (east && west) s.a = 13 + 2 * not(westSouth) + not(eastSouth);
  }

  if (closedCount === 3 && not(north) && south) {
    s.c = 1;
    if (not(up)) s.b = 5 + 2 * not(westSouth) + not(eastSouth);
    if (not(east)) s.b = 5 + 2 * not(upSouth) + not(downSouth);
    if (not(down)) s.b = 5 + 2 * not(eastSouth) + not(westSouth);
    if (not(west)) s.b = 5 + 2 * not(downSouth) + not(upSouth);
    if (not(up)) s.a = 1 + 4 * not(westDown) + 8 * not(eastDown);
    if (not(east)) s.a = 2 + 4 * not(westUp) + 8 * not(westDown);
    if (not(down)) s.a = 3 + 4 * not(eastUp) + 8 * not(westUp);
    if (not(west)) s.a = 4 + 4 * not(eastDown) + 8 * not(eastUp);
  }

  // --- wall on the north side only -------------------------------------------------------
  if (openCount === 2 && up !== down && north && not(south)) {
    s.b =
      9 +
      Number(
        (not(east) && not(up) && not(westDown)) ||
          (not(east) && not(down) && not(westUp)) ||
          (not(west) && not(down) && not(eastUp)) ||
          (not(west) && not(up) && not(eastDown)),
      );
    s.c = 1;
    if (not(east) && not(up)) s.a = 8 * not(downNorth) + 4 * not(westNorth) + 1;
    if (not(east) && not(down)) s.a = 8 * not(westNorth) + 4 * not(upNorth) + 2;
    if (not(west) && not(down)) s.a = 8 * not(upNorth) + 4 * not(eastNorth) + 3;
    if (not(west) && not(up)) s.a = 8 * not(eastNorth) + 4 * not(downNorth) + 4;
  }

  if (up + down !== east + west && not(south) && north) {
    s.b = 11;
    s.c = 1;
    if (not(up) && down) s.a = 1 + 4 * not(downNorth);
    if (not(east) && west) s.a = 2 + 4 * not(westNorth);
    if (not(down) && up) s.a = 3 + 4 * not(upNorth);
    if (not(west) && east) s.a = 4 + 4 * not(eastNorth);
    if (up && down) s.a = 9 + 2 * not(downNorth) + not(upNorth);
    if (east && west) s.a = 13 + 2 * not(westNorth) + not(eastNorth);
  }

  if (closedCount === 3 && north && not(south)) {
    if (not(up)) s.b = 12 + 2 * not(westNorth) + not(eastNorth);
    s.c = 1;
    if (not(west)) s.b = 12 + 2 * not(downNorth) + not(upNorth);
    if (not(down)) s.b = 12 + 2 * not(eastNorth) + not(westNorth);
    if (not(east)) s.b = 12 + 2 * not(upNorth) + not(downNorth);
    if (not(up)) s.a = 1 + 4 * not(westDown) + 8 * not(eastDown);
    if (not(east)) s.a = 2 + 4 * not(westUp) + 8 * not(westDown);
    if (not(down)) s.a = 3 + 4 * not(eastUp) + 8 * not(westUp);
    if (not(west)) s.a = 4 + 4 * not(eastDown) + 8 * not(eastUp);
  }

  // --- wall on both north and south ------------------------------------------------------
  if (south && north && closedCount === 1) {
    s.b = 1;
    s.c = 2;
    if (east) s.a = 2 * not(eastSouth) + not(eastNorth) + 1;
    if (down) s.a = 2 * not(downSouth) + not(downNorth) + 5;
    if (west) s.a = 2 * not(westSouth) + not(westNorth) + 9;
    if (up) s.a = 2 * not(upSouth) + not(upNorth) + 13;
  }

  if (south && north && openCount === 2) {
    s.c = 2;
    s.b =
      2 * (down * east) + 3 * (up * east) + 4 * (up * west) + 5 * (down * west);
    if (east && down)
      s.a =
        8 * not(eastNorth) +
        4 * not(eastSouth) +
        2 * not(downNorth) +
        not(downSouth) +
        1;
    if (east && up)
      s.a =
        8 * not(eastNorth) +
        4 * not(eastSouth) +
        2 * not(upNorth) +
        not(upSouth) +
        1;
    if (west && up)
      s.a =
        8 * not(westNorth) +
        4 * not(westSouth) +
        2 * not(upNorth) +
        not(upSouth) +
        1;
    if (west && down)
      s.a =
        8 * not(westNorth) +
        4 * not(westSouth) +
        2 * not(downNorth) +
        not(downSouth) +
        1;
  }

  // --- no wall north/south ---------------------------------------------------------------
  if (not(south) && not(north) && (east || west || up || down)) {
    s.c = 2;
    s.b = 6;
    if (down && west && not(up) && not(east)) s.a = 1 + 4 * not(westDown);
    if (up && west && not(down) && not(east)) s.a = 2 + 4 * not(westUp);
    if (up && east && not(down) && not(west)) s.a = 3 + 4 * not(eastUp);
    if (down && east && not(up) && not(west)) s.a = 4 + 4 * not(eastDown);
    if (not(east) && west && not(up) && not(down)) s.a = 9;
    if (east && not(west) && not(up) && not(down)) s.a = 10;
    if (not(east) && not(west) && not(up) && down) s.a = 11;
    if (not(east) && not(west) && up && not(down)) s.a = 12;
    if (not(east) && not(west) && up && down) s.a = 13;
    if (east && west && not(up) && not(down)) s.a = 14;
  }

  if (closedCount === 3 && not(south) && not(north)) {
    s.c = 1;
    s.b = 1;
    if (not(up)) s.a = 1 + 2 * not(eastDown) + not(westDown);
    if (not(east)) s.a = 5 + 2 * not(westDown) + not(westUp);
    if (not(down)) s.a = 9 + 2 * not(westUp) + not(eastUp);
    if (not(west)) s.a = 13 + 2 * not(eastUp) + not(eastDown);
  }

  // --- fully enclosed on a plane, one open end -------------------------------------------
  if (up && down && east && west && (not(south) || not(north))) {
    s.c = 2;
    s.b = 7 + 2 * north + south;
    s.a =
      8 * not(westDown) + 4 * not(eastDown) + 2 * not(eastUp) + not(westUp) + 1;
  }

  if (up && down && south && north && (not(east) || not(west))) {
    s.c = 2;
    s.b = 10 + 2 * west + east;
    s.a =
      8 * not(downSouth) +
      4 * not(downNorth) +
      2 * not(upNorth) +
      not(upSouth) +
      1;
  }

  if (south && north && east && west && (not(up) || not(down))) {
    s.c = 2;
    s.b = 13 + 2 * up + down;
    s.a =
      8 * not(eastSouth) +
      4 * not(westSouth) +
      2 * not(westNorth) +
      not(eastNorth) +
      1;
  }

  // --- completely surrounded by the same glass: every face is hidden (vanilla glass behaviour) ----
  // (a=5, b=16, c=1) is otherwise unused: the default b=16 states only use a=1..4. The old result
  // (a=4) was shared with "only north+south connected", which must keep its side borders.
  if (up && down && east && west && south && north) {
    s.a = 5;
    s.b = 16;
    s.c = 1;
  }

  return s;
}

function readNeighbours(
  probe: NeighbourProbe,
  id: string,
  x: number,
  y: number,
  z: number,
): FullNeighbours {
  const same = (dx: number, dy: number, dz: number): number =>
    probe.at(x + dx, y + dy, z + dz) === id ? 1 : 0;
  return {
    east: same(1, 0, 0),
    west: same(-1, 0, 0),
    up: same(0, 1, 0),
    down: same(0, -1, 0),
    south: same(0, 0, 1),
    north: same(0, 0, -1),
    eastUp: same(1, 1, 0),
    westUp: same(-1, 1, 0),
    eastDown: same(1, -1, 0),
    westDown: same(-1, -1, 0),
    eastSouth: same(1, 0, 1),
    westSouth: same(-1, 0, 1),
    eastNorth: same(1, 0, -1),
    westNorth: same(-1, 0, -1),
    upSouth: same(0, 1, 1),
    downSouth: same(0, -1, 1),
    upNorth: same(0, 1, -1),
    downNorth: same(0, -1, -1),
  };
}

export function solveFull(block: Block, probe: NeighbourProbe): void {
  const { x, y, z } = block.location;
  const state = resolveFullBlock(readNeighbours(probe, block.typeId, x, y, z));
  applyStates(block, {
    'data:a': state.a,
    'data:b': state.b,
    'data:c': state.c,
  });
}

const NEIGHBOUR_OFFSETS: readonly Vector3[] = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: -1, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 },
  { x: 1, y: 1, z: 0 },
  { x: -1, y: 1, z: 0 },
  { x: 1, y: -1, z: 0 },
  { x: -1, y: -1, z: 0 },
  { x: 1, y: 0, z: 1 },
  { x: -1, y: 0, z: 1 },
  { x: 1, y: 0, z: -1 },
  { x: -1, y: 0, z: -1 },
  { x: 0, y: 1, z: 1 },
  { x: 0, y: -1, z: 1 },
  { x: 0, y: 1, z: -1 },
  { x: 0, y: -1, z: -1 },
];

/**
 * Re-solves every full glass block of `typeId` around `loc` (not `loc` itself).
 * Used when a block of that type was removed, so `loc` is already air.
 */
export function refreshFullNeighbours(
  typeId: string,
  loc: Vector3,
  probe: NeighbourProbe,
): void {
  for (const off of NEIGHBOUR_OFFSETS) {
    const b = probe.dimension.getBlock({
      x: loc.x + off.x,
      y: loc.y + off.y,
      z: loc.z + off.z,
    });
    if (b?.typeId === typeId) solveFull(b, probe);
  }
}

/** Re-solves a full glass block and every same-type full glass block around it. */
export function refreshFullAround(
  block: Block,
  probe: NeighbourProbe = new NeighbourProbe(block.dimension),
): void {
  solveFull(block, probe);
  refreshFullNeighbours(block.typeId, block.location, probe);
}
