import { ItemStack } from '@minecraft/server';
import itemRulesJson from './shelfItems.json';
import groupsJson from './shelfGroups.json';

/**
 * Item rules (shelfItems.json file) - shelfItemRules.ts file. Needs "resolveJsonModule": true in tsconfig
 * and a bundler that accepts JSON imports (esbuild, rollup, webpack...).
 */
export type RuleKind = 'block' | 'flat';
type Vec3 = [number, number, number];

export interface ItemRule {
  id?: string;
  match?: string;
  tag?: string;
  kind?: RuleKind;
  rotation?: Vec3;
  scale?: number;
  offset?: Vec3;
}

export interface ResolvedRule {
  kind?: RuleKind;
  rotation: Vec3;
  scale: number;
  offset: Vec3;
}

interface RulesFile {
  flat_patterns?: string[];
  rules?: ItemRule[];
}

interface ItemGroup {
  name?: string;
  tags?: string[];
  ids?: string[];
  match?: string[];
  kind?: RuleKind;
  /** Pixels; positive = deeper into the shelf (toward the back). */
  depth?: number;
  /** Pixels; positive = up. */
  height?: number;
  rotation?: Vec3;
  scale?: number;
  offset?: Vec3;
}

const file = itemRulesJson as RulesFile;
const groupFile = groupsJson as unknown as { groups?: ItemGroup[] };

function compile(pattern: string | undefined): RegExp | undefined {
  if (!pattern) return undefined;
  try {
    return new RegExp(pattern);
  } catch {
    console.warn(`[shelf] invalid regex in shelfItems.json: ${pattern}`);
    return undefined;
  }
}

const flatRegexes = (file.flat_patterns ?? [])
  .map(compile)
  .filter((r): r is RegExp => r !== undefined);

const rules = (file.rules ?? []).map((rule) => ({ rule, regex: compile(rule.match) }));

const groups = (groupFile.groups ?? []).map((group) => ({
  group,
  regexes: (group.match ?? []).map(compile).filter((r): r is RegExp => r !== undefined),
}));

function hasTag(item: ItemStack, tag: string): boolean {
  try {
    return item.hasTag(tag);
  } catch {
    return false;
  }
}

/** First group that contains the item (by tag, exact id or regex). */
export function resolveGroup(item: ItemStack): ResolvedRule | undefined {
  for (const { group, regexes } of groups) {
    const hit =
      (group.ids ?? []).includes(item.typeId) ||
      regexes.some((r) => r.test(item.typeId)) ||
      (group.tags ?? []).some((tag) => hasTag(item, tag));
    if (!hit) continue;
    const offset = group.offset ?? [0, 0, 0];
    return {
      kind: group.kind,
      rotation: group.rotation ?? [0, 0, 0],
      scale: group.scale ?? 1,
      // depth goes to z (+ = back) and height to y, both in pixels
      offset: [offset[0], offset[1] + (group.height ?? 0), offset[2] + (group.depth ?? 0)],
    };
  }
  return undefined;
}

/** Is the item drawn as a flat sprite by the flat_patterns list? */
export function matchesFlatPattern(typeId: string): boolean {
  return flatRegexes.some((r) => r.test(typeId));
}

/** First rule that matches the item (exact id, regex or tag), with neutral values for anything missing. */
function resolveItemRule(item: ItemStack): ResolvedRule | undefined {
  for (const { rule, regex } of rules) {
    let hit = false;
    if (rule.id !== undefined) hit = rule.id === item.typeId;
    else if (regex) hit = regex.test(item.typeId);
    else if (rule.tag) {
      try {
        hit = item.hasTag(rule.tag);
      } catch {
        hit = false;
      }
    }
    if (!hit) continue;
    return {
      kind: rule.kind,
      rotation: rule.rotation ?? [0, 0, 0],
      scale: rule.scale ?? 1,
      offset: rule.offset ?? [0, 0, 0],
    };
  }
  return undefined;
}

/** Group placement and exact-item rule combined (rule kind wins; rotation/offset add; scale multiplies). */
export function resolveRule(item: ItemStack): ResolvedRule | undefined {
  const g = resolveGroup(item);
  const r = resolveItemRule(item);
  if (!g) return r;
  if (!r) return g;
  return {
    kind: r.kind ?? g.kind,
    rotation: [g.rotation[0] + r.rotation[0], g.rotation[1] + r.rotation[1], g.rotation[2] + r.rotation[2]],
    scale: g.scale * r.scale,
    offset: [g.offset[0] + r.offset[0], g.offset[1] + r.offset[1], g.offset[2] + r.offset[2]],
  };
}
