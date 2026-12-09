import type { AccessMode, Config, Direction, RedstoneMode } from "./types";

const num = (v: unknown, fallback: number, min: number, max: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const oneOf = <T extends string>(v: unknown, options: readonly T[], fallback: T): T =>
  options.includes(v as T) ? (v as T) : fallback;

const cache = new WeakMap<object, Config>();

/** Validates the parameters written in the block JSON (cached per params object). */
export function readConfig(raw: unknown): Config {
  if (raw && typeof raw === "object") {
    const hit = cache.get(raw);
    if (hit) return hit;
  }
  const p = (raw ?? {}) as Record<string, unknown>;
  if (typeof p.entity !== "string") throw new Error("[animBlock] the 'entity' parameter is required");
  const enter = num(p.proximity_enter, 0, 0, 32);
  const cfg: Config = {
    entity: p.entity,
    parts: Math.floor(num(p.parts, 1, 1, 4)),
    direction: oneOf<Direction>(p.direction, ["up", "down", "north", "south", "east", "west"], "up"),
    open_ticks: Math.floor(num(p.open_ticks, 8, 1, 200)),
    close_ticks: Math.floor(num(p.close_ticks, 8, 1, 200)),
    auto_close_ticks: Math.floor(num(p.auto_close_ticks, 0, 0, 72000)),
    redstone: oneOf<RedstoneMode>(p.redstone, ["off", "follow", "toggle", "pulse"], "follow"),
    access: oneOf<AccessMode>(p.access, ["public", "owner", "key"], "public"),
    key_item: str(p.key_item, "minecraft:tripwire_hook"),
    variant_tool: str(p.variant_tool, "minecraft:stick"),
    variants: Math.floor(num(p.variants, 1, 1, 16)),
    /** Model index read by the entity's render controller via q.property('bs:model'). */
    model: Math.floor(num(p.model, 0, 0, 15)),
    skin: Math.floor(num(p.skin, 0, 0, 15)),
    proximity_enter: enter,
    proximity_exit: num(p.proximity_exit, enter + 1, enter, 40),
    pair: p.pair === true,
    container: p.container === true,
    comparator: p.comparator !== false,
    redstone_output: p.redstone_output === true,
    keep_open: p.keep_open === true,
    connect: p.connect === true,
    pair_slots: Math.floor(num(p.pair_slots, 54, 1, 54)),
    pair_model: Math.floor(num(p.pair_model, 1, 0, 15)),
    pair_title: str(p.pair_title, "container.chestDouble"),
    hoppers: p.hoppers === true,
    hopper_ticks: Math.floor(num(p.hopper_ticks, 8, 1, 200)),
    hopper_amount: Math.floor(num(p.hopper_amount, 1, 1, 64)),
    chest_obstruction: p.chest_obstruction !== false,
    rename: p.rename !== false,
    sound_open: str(p.sound_open),
    sound_close: str(p.sound_close),
    sound_locked: str(p.sound_locked),
    particle: str(p.particle),
  };
  if (raw && typeof raw === "object") cache.set(raw, cfg);
  return cfg;
}

/** Safe variant for event handlers: logs instead of throwing. */
export function tryReadConfig(raw: unknown): Config | undefined {
  try {
    return readConfig(raw);
  } catch (error) {
    console.warn(String(error));
    return undefined;
  }
}
