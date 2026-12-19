import { BlockTypes, ItemStack } from '@minecraft/server';
import itemsJson from './shelfItems.json';

/**
 * Special control of items (shelfItems.json). Needs "resolveJsonModule": true and a bundler that
 * accepts JSON imports (esbuild, rollup, webpack...).
 *
 * The three ways an item is drawn in the entity's hand (same visuals as create:conveyor_item):
 *   item          flat sprites (stick, apple, doors, flowers...)
 *   block         3D blocks
 *   hand_equipped tools and rods held like in the player's hand
 */
type Vec3 = [number, number, number];

export type ItemVisual = 'item' | 'block' | 'hand_equipped';
export const ITEM_VISUALS: readonly ItemVisual[] = ['item', 'block', 'hand_equipped'];

/** Rotation (degrees, added), scale (multiplied) and offset (pixels, added). */
export interface Trim {
  rotation: Vec3;
  scale: number;
  offset: Vec3;
}

export interface ItemGroup extends Partial<Trim> {
  name: string;
  tags?: string[];
  ids?: string[];
  /** Regexes tested against the item id. */
  match?: string[];
  visual?: ItemVisual;
}

interface ItemsFile {
  visuals?: Partial<Record<ItemVisual, Partial<Trim>>>;
  groups?: ItemGroup[];
  flat_items?: string[];
}

const file = itemsJson as unknown as ItemsFile;

const trim = (t?: Partial<Trim>): Trim => ({
  rotation: t?.rotation ?? [0, 0, 0],
  scale: t?.scale ?? 1,
  offset: t?.offset ?? [0, 0, 0],
});

function compile(pattern: string): RegExp | undefined {
  try {
    return new RegExp(pattern);
  } catch {
    console.warn(`[shelf] invalid regex in shelfItems.json: ${pattern}`);
    return undefined;
  }
}
const compileAll = (list?: string[]): RegExp[] =>
  (list ?? []).map(compile).filter((r): r is RegExp => r !== undefined);

const groups = (file.groups ?? []).map((group) => ({ group, regexes: compileAll(group.match) }));
const flatItems = compileAll(file.flat_items);

/** Base calibration of a visual (from the JSON). */
export const visualBase = (v: ItemVisual): Trim => trim(file.visuals?.[v]);

/** Base calibration of a group (from the JSON). */
export function groupBase(name: string): Trim {
  return trim(groups.find((g) => g.group.name === name)?.group);
}

export const groupNames = (): string[] => groups.map((g) => g.group.name);

function hasTag(item: ItemStack, tag: string): boolean {
  try {
    return item.hasTag(tag);
  } catch {
    return false;
  }
}

/** First group of the JSON that contains the item. */
export function groupOf(item: ItemStack): ItemGroup | undefined {
  for (const { group, regexes } of groups) {
    if (
      (group.ids ?? []).includes(item.typeId) ||
      regexes.some((r) => r.test(item.typeId)) ||
      (group.tags ?? []).some((tag) => hasTag(item, tag))
    ) {
      return group;
    }
  }
  return undefined;
}

/** Visual picked automatically: real blocks -> block, everything else -> item. */
export function autoVisual(item: ItemStack): ItemVisual {
  let isBlock = false;
  try {
    isBlock = BlockTypes.get(item.typeId) !== undefined;
  } catch {
    isBlock = false;
  }
  return isBlock && !flatItems.some((r) => r.test(item.typeId)) ? 'block' : 'item';
}
