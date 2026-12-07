import {
  BlockPermutation,
  ItemStack,
  system,
  world,
  type Block,
  type Dimension,
  type Player,
  type Vector3,
} from '@minecraft/server';
import { controller } from '../core/controller';
import { blockState } from '../core/geometry';
import { tryConnect } from './pairing';
import { store } from '../core/store';
import { State, type BlockRecord, type Direction } from '../core/types';
import { sync } from '../core/visual';

/**
 * Swaps a connected pair of single blocks for the two parts of a native
 * multi-block, and splits it back when a part is mined.
 * In the large block, cardinal_direction is the axis part 0 > part 1 and
 * bs:facing is the front of the chest.
 * Script placement of multi-blocks is not documented: every conversion is
 * verified and rolled back if the game did not accept it.
 */
const LARGE: Record<string, string> = { 'bs:chest': 'bs:chest_large' };
const SINGLE: Record<string, string> = { 'bs:chest_large': 'bs:chest' };
const PART = 'minecraft:multi_block_part';
const CARDINAL = 'minecraft:cardinal_direction';

const converting = new Set<string>();
/** True while a structure's blocks are being swapped (onBreak must ignore it). */
export const isConverting = (id: string): boolean => converting.has(id);

type Items = (ItemStack | undefined)[];

const containerAt = (dim: Dimension, p: Vector3) =>
  dim.getBlock(p)?.getComponent('minecraft:inventory')?.container;

/** Reads and empties a container, so replacing the block never drops or duplicates items. */
function take(dim: Dimension, p: Vector3): Items {
  const c = containerAt(dim, p);
  if (!c) return [];
  const items = Array.from({ length: c.size }, (_, i) => c.getItem(i));
  c.clearAll();
  return items;
}

function put(dim: Dimension, p: Vector3, items: Items): void {
  const c = containerAt(dim, p);
  items.forEach((item, i) => {
    if (!item) return;
    if (c && i < c.size) c.setItem(i, item);
    else dim.spawnItem(item, p);
  });
}

function setBlock(
  dim: Dimension,
  p: Vector3,
  type: string,
  states: Record<string, string | number> = {},
): void {
  dim
    .getBlock(p)
    ?.setPermutation(BlockPermutation.resolve(type as any, states as any));
}

const directionTo = (a: Vector3, b: Vector3): Direction =>
  b.x > a.x ? 'east' : b.x < a.x ? 'west' : b.z > a.z ? 'south' : 'north';

function release(ids: string[]): void {
  system.runTimeout(() => ids.forEach((id) => converting.delete(id)), 2);
}

export function toLarge(idA: string, idB: string): void {
  const a = store.get(idA);
  const b = store.get(idB);
  if (
    !a ||
    !b ||
    a.type !== b.type ||
    converting.has(idA) ||
    converting.has(idB)
  )
    return;
  const single = a.type;
  const large = LARGE[single];
  if (!large) return;
  const dim = world.getDimension(a.dim);
  const pa = a.parts[0]!;
  const pb = b.parts[0]!;
  const block = dim.getBlock(pa);
  if (!block || !dim.getBlock(pb)) return;
  const facing = String(blockState(block, CARDINAL));
  const ids = [idA, idB];
  const itemsA = take(dim, pa);
  const itemsB = take(dim, pb);
  ids.forEach((id) => converting.add(id));

  const setType = (type: string) => {
    for (const [id, r] of [
      [idA, a],
      [idB, b],
    ] as const) {
      r.type = type;
      store.save(id, r);
    }
  };
  const finish = () => {
    put(dim, pa, itemsA);
    put(dim, pb, itemsB);
    sync(idA, a);
    sync(idB, b);
    release(ids);
  };
  const rollback = () => {
    setType(single);
    for (const p of [pa, pb]) setBlock(dim, p, 'minecraft:air');
    for (const p of [pa, pb]) setBlock(dim, p, single, { [CARDINAL]: facing });
    console.warn(
      '[animBlock] the game rejected the multi-block conversion; kept two single blocks',
    );
    finish();
  };

  /** Tries each end as part 0, one at a time. */
  const attempt = (orders: [Vector3, Vector3][]) => {
    const order = orders.shift();
    if (!order) return rollback();
    const [first, second] = order;
    const axis = directionTo(first, second);
    try {
      for (const p of order) setBlock(dim, p, 'minecraft:air');
      order.forEach((p, part) =>
        setBlock(dim, p, large, {
          [CARDINAL]: axis,
          'bs:facing': facing,
          [PART]: part,
        }),
      );
    } catch (error) {
      console.warn(`[animBlock] multi-block: ${error}`);
    }
    system.runTimeout(() => {
      const ok = [first, second].every((p, part) => {
        const bl = dim.getBlock(p);
        return (
          bl?.typeId === large &&
          blockState(bl, PART) === part &&
          containerAt(dim, p) !== undefined
        );
      });
      if (ok) finish();
      else attempt(orders);
    }, 2);
  };

  setType(large);
  attempt([
    [pa, pb],
    [pb, pa],
  ]);
}

export const isLarge = (type: string): boolean => type in SINGLE;

/**
 * Turns large parts back into single blocks in place, keeping records and items
 * (manual unlink, or a partner left behind by a piston). `done` runs after the release,
 * so it may call tryConnect safely.
 */
export function toSingle(ids: string[], done?: () => void): void {
  const parts = ids.flatMap((id) => {
    const r = store.get(id);
    const single = r ? SINGLE[r.type] : undefined;
    if (!r || !single || converting.has(id)) return [];
    const dim = world.getDimension(r.dim);
    const p = r.parts[0]!;
    const block = dim.getBlock(p);
    if (!block) return [];
    const facing = String(blockState(block, 'bs:facing'));
    return [{ id, r, dim, p, single, facing, items: [] as Items }];
  });
  if (parts.length === 0) {
    done?.();
    return;
  }
  const locked = parts.map((x) => x.id);
  locked.forEach((id) => converting.add(id));
  try {
    for (const x of parts) x.items = take(x.dim, x.p);
    // every part to air first: a native multi-block may remove its other part
    for (const x of parts) setBlock(x.dim, x.p, 'minecraft:air');
    for (const x of parts) {
      setBlock(x.dim, x.p, x.single, { [CARDINAL]: x.facing });
      x.r.type = x.single;
      store.save(x.id, x.r);
    }
  } catch (error) {
    console.warn(`[animBlock] toSingle: ${error}`);
  }
  system.runTimeout(() => {
    for (const x of parts) {
      put(x.dim, x.p, x.items);
      sync(x.id, x.r);
    }
    release(locked);
    if (done) system.runTimeout(done, 3); // after the release
  }, 1);
}

/**
 * Breaks one half: it drops, the other one becomes a single block again.
 * dropSelf is false when mined in creative.
 */
function split(id: string, dropSelf: boolean): void {
  const r = store.get(id);
  const otherId = r?.link?.other;
  const other = otherId ? store.get(otherId) : undefined;
  if (!r || !otherId || !other || converting.has(id)) return;
  const single = SINGLE[r.type];
  const dim = world.getDimension(r.dim);
  const mined = r.parts[0]!;
  const kept = other.parts[0]!;
  const block = dim.getBlock(mined);
  if (!single || !block || !dim.getBlock(kept)) return;
  const facing = String(blockState(block, 'bs:facing'));
  const old: BlockRecord = { ...other };
  const variant = (r.link!.role === 'primary' ? r : other).variant;
  const center = { x: mined.x + 0.5, y: mined.y + 0.5, z: mined.z + 0.5 };
  const drop = (items: Items) => {
    for (const item of items) if (item) dim.spawnItem(item, center);
  };
  const ids = [id, otherId];
  let minedItems: Items = [];
  let keptItems: Items = [];

  ids.forEach((i) => converting.add(i));
  try {
    minedItems = take(dim, mined);
    keptItems = take(dim, kept);
    const secondary = r.link!.role === 'primary' ? otherId : id;
    const primary = secondary === id ? otherId : id;
    // unlink first, so removing the records does not try to reconnect them
    delete r.link;
    delete other.link;
    controller.destroy(secondary);
    controller.destroy(primary);
    for (const p of [mined, kept]) setBlock(dim, p, 'minecraft:air');
    setBlock(dim, kept, single, { [CARDINAL]: facing });
    drop(minedItems);
    if (dropSelf) dim.spawnItem(new ItemStack(single, 1), center);
    dim.playSound('dig.wood', center);
  } catch (error) {
    console.warn(`[animBlock] split ${id}: ${error}`);
    drop(minedItems);
    drop(keptItems);
    release(ids); // never leave the structure locked
    return;
  }

  system.runTimeout(() => {
    release(ids);
    const newBlock = dim.getBlock(kept);
    if (!newBlock) return drop(keptItems);
    put(dim, kept, keptItems);
    const newId = controller.register(newBlock, old.cfg, old.owner);
    const rec = newId ? store.get(newId) : undefined;
    if (!newId || !rec) return;
    Object.assign(rec, { owner: old.owner, locked: old.locked, variant });
    store.save(newId, rec);
    sync(newId, rec);
    system.runTimeout(() => tryConnect(newId), 3); // after the release
  }, 1);
}

/** The large block item (pick block, loot) is always turned into the single one. */
function replaceLargeItems(player: Player): void {
  const c = player.getComponent('minecraft:inventory')?.container;
  if (!c) return;
  for (let i = 0; i < c.size; i++) {
    const item = c.getItem(i);
    const single = item && SINGLE[item.typeId];
    if (single) c.setItem(i, new ItemStack(single, item.amount));
  }
}

/** Only linked large blocks need the scripted break. */
function linkedLargeAt(block: Block): string | undefined {
  if (!SINGLE[block.typeId]) return undefined;
  const id = store.idAt(block.dimension.id, block.location);
  return id && store.get(id)?.link ? id : undefined;
}

export function startMultiblock(): void {
  world.beforeEvents.playerBreakBlock.subscribe((ev) => {
    const id = linkedLargeAt(ev.block);
    if (!id) return; // anything else breaks natively
    ev.cancel = true;
    const dropSelf =
      String(ev.player.getGameMode()).toLowerCase() !== 'creative';
    system.run(() => split(id, dropSelf));
  });

  world.beforeEvents.explosion.subscribe((ev) => {
    const hit = new Set<string>();
    const rest = ev.getImpactedBlocks().filter((b) => {
      const id = linkedLargeAt(b);
      if (id) hit.add(id);
      return !id;
    });
    if (hit.size === 0) return;
    ev.setImpactedBlocks(rest);
    system.run(() => hit.forEach((id) => split(id, true)));
  });

  // pick block returns the single chest
  world.afterEvents.playerInventoryItemChange.subscribe(
    ({ player, itemStack }) => {
      if (itemStack && SINGLE[itemStack.typeId]) replaceLargeItems(player);
    },
  );
}
