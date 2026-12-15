import { ItemStack } from '@minecraft/server';
import itemRulesJson from './shelfItems.json';

/**
 * Regras de itens (arquivo shelfItems.json). Precisa de "resolveJsonModule": true no tsconfig
 * e de um bundler que aceite import de JSON (esbuild, rollup, webpack...).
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

const file = itemRulesJson as RulesFile;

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

const rules = (file.rules ?? []).map((rule) => ({
  rule,
  regex: compile(rule.match),
}));

/** O item é desenhado como sprite plano pelo padrão da lista flat_patterns? */
export function matchesFlatPattern(typeId: string): boolean {
  return flatRegexes.some((r) => r.test(typeId));
}

/** Primeira regra que combina com o item (id exato, regex ou tag), já com valores neutros no que faltar. */
export function resolveRule(item: ItemStack): ResolvedRule | undefined {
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
