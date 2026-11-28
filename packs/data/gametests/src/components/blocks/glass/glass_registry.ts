export type GlassKind = "block" | "pane";

export interface GlassDef {
  /** Custom block id, e.g. "bs:cglass_frosted" */
  id: string;
  kind: GlassKind;
  /** Optional vanilla block/item that is swapped to this glass when placed / held. */
  vanilla?: string;
}

export interface GlassSetOptions {
  namespace?: string;
  /** Register only one of the two. Default: both. */
  block?: boolean;
  pane?: boolean;
  /** Vanilla ids to swap from (optional). */
  vanillaBlock?: string;
  vanillaPane?: string;
}

const glasses = new Map<string, GlassDef>();

/** vanilla id -> custom id (live object, updated by registerGlass) */
export const ITEM_MAP: Record<string, string> = Object.create(null);
/** custom id -> vanilla id (live object, updated by registerGlass) */
export const VANILLA_MAP: Record<string, string> = Object.create(null);

export function registerGlass(def: GlassDef): void {
  if (!def.id.includes(":")) {
    console.warn(`Voxen CG: invalid glass id "${def.id}" (missing namespace)`);
    return;
  }
  if (glasses.has(def.id)) console.warn(`Voxen CG: glass "${def.id}" registered twice, overriding`);
  glasses.set(def.id, def);

  if (def.vanilla) {
    const prev = ITEM_MAP[def.vanilla];
    if (prev && prev !== def.id) console.warn(`Voxen CG: vanilla "${def.vanilla}" remapped from "${prev}" to "${def.id}"`);
    ITEM_MAP[def.vanilla] = def.id;
    VANILLA_MAP[def.id] = def.vanilla;
  }
}

export function registerGlasses(defs: readonly GlassDef[]): void {
  for (const def of defs) registerGlass(def);
}

/** Registers "<ns>:cglass_<name>" and/or "<ns>:cpane_<name>". */
export function registerGlassSet(name: string, opts: GlassSetOptions = {}): void {
  const ns = opts.namespace ?? "bs";
  if (opts.block !== false) registerGlass({ id: `${ns}:cglass_${name}`, kind: "block", vanilla: opts.vanillaBlock });
  if (opts.pane !== false) registerGlass({ id: `${ns}:cpane_${name}`, kind: "pane", vanilla: opts.vanillaPane });
}

export interface GlassMapFile {
  /** vanilla id -> custom full glass id */
  blocks?: Record<string, string>;
  /** vanilla id -> custom pane id */
  panes?: Record<string, string>;
  /** custom glasses with no vanilla counterpart */
  standalone?: { blocks?: string[]; panes?: string[] };
}

export function loadGlassMap(map: GlassMapFile): void {
  for (const [vanilla, id] of Object.entries(map.blocks ?? {})) registerGlass({ id, kind: "block", vanilla });
  for (const [vanilla, id] of Object.entries(map.panes ?? {})) registerGlass({ id, kind: "pane", vanilla });
  for (const id of map.standalone?.blocks ?? []) registerGlass({ id, kind: "block" });
  for (const id of map.standalone?.panes ?? []) registerGlass({ id, kind: "pane" });
}

export function isGlass(id: string): boolean {
  return glasses.has(id);
}

export function isFullGlass(id: string): boolean {
  return glasses.get(id)?.kind === "block";
}

export function isPaneGlass(id: string): boolean {
  return glasses.get(id)?.kind === "pane";
}
