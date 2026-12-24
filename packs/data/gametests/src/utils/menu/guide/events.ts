import { system, world, Player } from '@minecraft/server';
import {
  EventConfig,
  EventType,
  Saved,
  execute,
  hasInfinite,
  loadEvents,
  shortDim,
} from './logic';

// ---------- custom events: world events that run saved steps ----------
const readyAt = new Map<string, number>(); // event:player -> tick

// Filter syntax, comma separated:
//   "stone, dirt"  any of them        "!dirt"      anything except it
//   "*_pickaxe"    "*" is a wildcard  "!*_pickaxe" anything but pickaxes
// An empty filter matches everything. Exclusions always win.
const passesFilter = (
  filter: string | undefined,
  values: string[],
  same: (entry: string, value: string) => boolean,
) => {
  const entries = (filter ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const has = (entry: string) => values.some((v) => same(entry, v));
  const wanted = entries.filter((e) => !e.startsWith('!'));
  const banned = entries
    .filter((e) => e.startsWith('!'))
    .map((e) => e.slice(1).trim());
  return !banned.some(has) && (!wanted.length || wanted.some(has));
};

// "dirt" means "minecraft:dirt"; wildcards without ":" also reach add-on ids
const sameId = (entry: string, id: string) => {
  let pattern = entry.toLowerCase();
  let value = id;
  if (!pattern.includes(':')) {
    if (pattern.includes('*')) value = id.slice(id.indexOf(':') + 1);
    else pattern = `minecraft:${pattern}`;
  }
  const regex = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${regex}$`).test(value);
};

// no value (empty hand, unknown killer) only passes exclusions
const matches = (filter: string | undefined, id: string | undefined) =>
  passesFilter(filter, id ? [id] : [], sameId);

const heldItem = (p: Player) =>
  p.getComponent('minecraft:inventory')?.container.getItem(p.selectedSlotIndex)
    ?.typeId;

const passes = (
  cfg: EventConfig,
  p: Player,
  target: string | undefined,
  held: string | undefined,
) =>
  matches(cfg.target, target) &&
  matches(cfg.held, held) &&
  passesFilter(cfg.tag, p.getTags(), (entry, tag) => entry === tag) &&
  (!cfg.dim || shortDim(p.dimension.id) === cfg.dim) &&
  (!cfg.sneaking || p.isSneaking === (cfg.sneaking === 'yes')) &&
  Math.random() * 100 < (cfg.chance ?? 100);

function run(c: Saved, p: Player, vars: Record<string, string>) {
  const key = `${c.name}:${p.id}`;
  if (c.cooldown && (readyAt.get(key) ?? 0) > system.currentTick) return;
  // an endless event never stacks; the others may overlap
  const started = execute(
    c,
    [p],
    p.dimension,
    p.id,
    !hasInfinite(c),
    vars,
    true,
  );
  if (started && c.cooldown) {
    readyAt.set(key, system.currentTick + c.cooldown * 20);
  }
}

// position = block or entity involved in the event
function fire(
  type: EventType,
  p: Player,
  target?: string,
  position?: { x: number; y: number; z: number },
  // item used for the action; by default what is in the hand now
  held: { id?: string } = { id: heldItem(p) },
  extra: Record<string, string> = {},
) {
  for (const c of loadEvents()) {
    const cfg = c.event;
    if (!cfg || cfg.type !== type || cfg.enabled === false) continue;
    try {
      if (!passes(cfg, p, target, held.id)) continue;
      const at = position ?? p.location;
      const id = (target ?? '').replace(/^minecraft:/, '');
      run(c, p, {
        target: id,
        block: id,
        bx: String(Math.floor(at.x)),
        by: String(Math.floor(at.y)),
        bz: String(Math.floor(at.z)),
        ...extra,
      });
    } catch (e) {
      console.warn(`[bs:event] ${c.name}:`, e);
    }
  }
}

const after = world.afterEvents;

after.playerBreakBlock.subscribe((e) =>
  fire(
    'blockBreak',
    e.player,
    e.brokenBlockPermutation.type.id,
    e.block.location,
    { id: e.itemStackBeforeBreak?.typeId },
  ),
);
after.playerPlaceBlock.subscribe(({ player, block }) => {
  const placed = block.typeId;
  fire('blockPlace', player, placed, block.location);

  // blockAbove: "target" is the block underneath, "held" is the placed one
  const base = block.below();
  if (!base || base.isAir) return;
  fire(
    'blockAbove',
    player,
    base.typeId,
    base.location,
    { id: placed },
    { above: placed.replace(/^minecraft:/, '') },
  );
});

// before event: also fires when the click changes nothing in the world
// (empty hand on a plain block), which the after event misses
world.beforeEvents.playerInteractWithBlock.subscribe((e) => {
  // ignores the repeats while the button is held
  if (!e.isFirstEvent || e.cancel) return;
  // read now: the block may change before the next tick
  const { player } = e;
  const id = e.block.typeId;
  const location = e.block.location;
  const held = { id: e.itemStack?.typeId };
  // before events are read-only, so the steps run on the next tick
  system.run(() => fire('blockInteract', player, id, location, held));
});
after.entityDie.subscribe(({ deadEntity, damageSource }) => {
  const killer = damageSource.damagingEntity;
  if (deadEntity instanceof Player) {
    fire('playerDie', deadEntity, killer?.typeId);
  }
  if (killer instanceof Player) {
    fire('entityKill', killer, deadEntity.typeId);
  }
});
after.entityHitEntity.subscribe(({ damagingEntity, hitEntity }) => {
  if (damagingEntity instanceof Player) {
    fire('entityHit', damagingEntity, hitEntity.typeId);
  }
});
after.itemUse.subscribe((e) => fire('itemUse', e.source, e.itemStack.typeId));
after.playerSpawn.subscribe((e) =>
  fire(e.initialSpawn ? 'join' : 'respawn', e.player),
);
after.playerDimensionChange.subscribe((e) =>
  fire('dimensionChange', e.player, e.toDimension.id),
);
