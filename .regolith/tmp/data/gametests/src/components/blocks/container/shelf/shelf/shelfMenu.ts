import {
  CommandPermissionLevel,
  CustomCommandOrigin,
  CustomCommandRegistry,
  CustomCommandStatus,
  Player,
  RawMessage,
  system,
  world,
} from '@minecraft/server';
import {
  CustomForm,
  DataDrivenScreenClosedReason,
  ObservableBoolean,
  ObservableNumber,
} from '@minecraft/server-ui';
import { DISPLAY_ID } from './constants';
import { DEFAULT_PLACEMENT, ItemPlacement } from './shelfGeometry';
import {
  Adjust,
  DEFAULT_POSE,
  Direction,
  ItemKind,
  ItemOverrides,
  ItemPose,
  NEUTRAL_ADJUST,
  applyPose,
  clonePose,
  isNeutralAdjust,
  loadOverrides,
  loadPlacement,
  loadPose,
  saveOverrides,
  savePose,
} from './shelfPose';

/**
 * Item adjustment menu (new format, data-driven UI / ore ui):  /bs:shelfmenu
 *
 * - Real time: every slider/toggle applies the pose to the shelves immediately.
 * - Precise rotation: coarse slider (1 degree) + fine slider (0.05 degree) per axis.
 * - Adjustment per kind (3D block / flat), per SLOT (left, middle, right), per block DIRECTION
 *   (south, west, north, east) and per ITEM (the one in your hand).
 * - Fixed item rules live in shelfItems.json; the final summary brings the lines ready to paste there.
 * - Chat log (on by default): while adjusting it shows ONLY what changed; on close it shows everything.
 * - Texts through translation keys (texts/*.lang, "bs.shelf.*").
 * Requires @minecraft/server-ui beta/preview (DDUI is experimental).
 */

const DIMENSIONS = ['overworld', 'nether', 'the_end'];
const MAX_TRIES = 6;
const LOG_DELAY_TICKS = 10;
const SLOT_KEYS = ['bs.shelf.slot.left', 'bs.shelf.slot.middle', 'bs.shelf.slot.right'];
/** Index = bs:facing value (0 south, 1 west, 2 north, 3 east). */
const DIR_KEYS = ['bs.shelf.dir.south', 'bs.shelf.dir.west', 'bs.shelf.dir.north', 'bs.shelf.dir.east'];
const KIND_FROM_SEL: (ItemKind | undefined)[] = [undefined, 'block', 'flat'];

/** Translated text for the UI (read from the .lang file of the player's language). */
const t = (key: string) => ({ translate: key });

const ADJUST_FIELDS: [keyof Adjust, string][] = [
  ['rx', 'bs.shelf.rot_x'],
  ['ry', 'bs.shelf.rot_y'],
  ['rz', 'bs.shelf.rot_z'],
  ['rxf', 'bs.shelf.rot_x_fine'],
  ['ryf', 'bs.shelf.rot_y_fine'],
  ['rzf', 'bs.shelf.rot_z_fine'],
  ['scale', 'bs.shelf.scale'],
  ['px', 'bs.shelf.pos_x'],
  ['py', 'bs.shelf.pos_y'],
  ['pz', 'bs.shelf.pos_z'],
];

function applyEverywhere(pose: ItemPose): number {
  let count = 0;
  for (const id of DIMENSIONS) {
    for (const entity of world.getDimension(id).getEntities({ type: DISPLAY_ID })) {
      applyPose(entity, pose);
      count++;
    }
  }
  return count;
}

/** Current base placement (from the block): read from any loaded display entity. */
function currentPlacement(): ItemPlacement {
  for (const id of DIMENSIONS) {
    const [entity] = world.getDimension(id).getEntities({ type: DISPLAY_ID });
    if (entity) return loadPlacement(entity);
  }
  return { ...DEFAULT_PLACEMENT, flat: { ...DEFAULT_PLACEMENT.flat } };
}

const round = (n: number, digits = 2): number => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

const trio = (a: number, b: number, c: number): string =>
  `${round(a, 2)}, ${round(b, 2)}, ${round(c, 2)}`;

const line = (key: string, ...args: (string | number)[]): RawMessage => ({
  translate: key,
  with: args.map(String),
});

// ---------------------------------------------------------------------------------------------
// Differences (log with only what changed)
// ---------------------------------------------------------------------------------------------

interface Entry {
  group: string;
  label: string;
  value: string;
}

interface ItemState {
  id?: string;
  adj?: Adjust;
  kind?: number;
}

function flatten(p: ItemPose, item?: ItemState): Map<string, Entry> {
  const out = new Map<string, Entry>();
  const add = (id: string, group: string, label: string, value: string | number | boolean) =>
    out.set(id, { group, label, value: typeof value === 'boolean' ? (value ? '✔' : '✘') : String(value) });
  const addAdjust = (prefix: string, group: string, a: Adjust) => {
    for (const [field, label] of ADJUST_FIELDS) add(`${prefix}.${field}`, group, label, a[field]);
  };

  addAdjust('block', 'bs.shelf.group.block', p.block);
  addAdjust('flat', 'bs.shelf.group.flat', p.flat);
  p.slots.forEach((s, i) => addAdjust(`slot${i}`, SLOT_KEYS[i], s));
  p.dirs.forEach((d, i) => {
    add(`dir${i}.rot`, DIR_KEYS[i], 'bs.shelf.dir.rot', d.rot);
    add(`dir${i}.x`, DIR_KEYS[i], 'bs.shelf.pos_x', d.x);
    add(`dir${i}.z`, DIR_KEYS[i], 'bs.shelf.pos_z', d.z);
  });
  add('spacing', 'bs.shelf.group.global', 'bs.shelf.spacing', p.spacing);
  add('flipSlots', 'bs.shelf.group.global', 'bs.shelf.flip_slots', p.flipSlots);
  add('flipDepth', 'bs.shelf.group.global', 'bs.shelf.flip_depth', p.flipDepth);
  add('flipFacing', 'bs.shelf.group.global', 'bs.shelf.flip_facing', p.flipFacing);
  if (item?.id && item.adj) {
    addAdjust('item', item.id, item.adj);
    add('item.kind', item.id, 'bs.shelf.item_kind', item.kind ?? 0);
  }
  return out;
}

/**
 * Only what changed between two poses, ORGANIZED by group:
 *   ── Adjustment ──
 *   ▸ Blocks
 *      Rotation Y: 10 → 15
 *   ▸ Left slot
 *      Position X: 0 → 0.5
 */
function diffMessages(before: ItemPose, after: ItemPose, beforeItem?: ItemState, afterItem?: ItemState): RawMessage[] {
  const a = flatten(before, beforeItem);
  const groups = new Map<string, RawMessage[]>();
  for (const [id, now] of flatten(after, afterItem)) {
    const old = a.get(id);
    if (!old || old.value === now.value) continue;
    const list = groups.get(now.group) ?? [];
    list.push({
      translate: 'bs.shelf.log.change',
      with: { rawtext: [{ translate: now.label }, { text: old.value }, { text: now.value }] },
    });
    groups.set(now.group, list);
  }
  if (groups.size === 0) return [];

  const out: RawMessage[] = [line('bs.shelf.log.batch')];
  for (const [group, list] of groups) {
    out.push({
      translate: 'bs.shelf.log.group',
      with: { rawtext: [group.startsWith('bs.') ? { translate: group } : { text: group }] },
    });
    out.push(...list);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Full summary (on close)
// ---------------------------------------------------------------------------------------------

const rotOf = (a: Adjust): [number, number, number] => [a.rx + a.rxf, a.ry + a.ryf, a.rz + a.rzf];

function finalBlockParams(p: ItemPose, base: ItemPlacement): Record<string, unknown> {
  const add = (b: [number, number, number], v: [number, number, number]) =>
    [b[0] + v[0], b[1] + v[1], b[2] + v[2]].map((n) => round(n, 2));
  const pos = (a: Adjust): [number, number, number] => [a.px, a.py, a.pz];
  return {
    item_rotation: add(base.rotation, rotOf(p.block)),
    item_scale: round(base.scale * p.block.scale, 3),
    item_offset: add(base.offset, pos(p.block)),
    item_spacing: round(base.spacing + p.spacing, 2),
    flat_item_rotation: add(base.flat.rotation, rotOf(p.flat)),
    flat_item_scale: round(base.flat.scale * p.flat.scale, 3),
    flat_item_offset: add(base.flat.offset, pos(p.flat)),
  };
}

/** Lines ready to paste into "rules" of shelfItems.json. */
function overrideRuleLines(overrides: ItemOverrides): string[] {
  return Object.entries(overrides).map(([id, o]) => {
    const rule: Record<string, unknown> = { id };
    if (o.kind) rule.kind = o.kind;
    rule.rotation = rotOf(o.adj).map((n) => round(n, 2));
    rule.scale = round(o.adj.scale, 3);
    rule.offset = [o.adj.px, o.adj.py, o.adj.pz].map((n) => round(n, 2));
    return JSON.stringify(rule);
  });
}

/** FULL summary (everything, not only what changed). */
function summaryMessages(p: ItemPose, base: ItemPlacement, overrides: ItemOverrides): RawMessage[] {
  const yesNo = (v: boolean): RawMessage => ({ translate: v ? 'bs.shelf.yes' : 'bs.shelf.no' });
  const out: RawMessage[] = [line('bs.shelf.log.title')];

  const adjustLines = (group: RawMessage, a: Adjust) => {
    out.push(
      { translate: 'bs.shelf.log.kind', with: { rawtext: [group] } },
      line('bs.shelf.log.rotation', trio(a.rx + a.rxf, a.ry + a.ryf, a.rz + a.rzf)),
      line('bs.shelf.log.scale', round(a.scale, 3)),
      line('bs.shelf.log.offset', trio(a.px, a.py, a.pz)),
    );
  };
  adjustLines({ translate: 'bs.shelf.group.block' }, p.block);
  adjustLines({ translate: 'bs.shelf.group.flat' }, p.flat);
  p.slots.forEach((s, i) => adjustLines({ translate: SLOT_KEYS[i] }, s));
  p.dirs.forEach((d: Direction, i) =>
    out.push({
      translate: 'bs.shelf.log.dir',
      with: { rawtext: [{ translate: DIR_KEYS[i] }, { text: String(d.rot) }, { text: String(d.x) }, { text: String(d.z) }] },
    }),
  );
  out.push(line('bs.shelf.log.spacing', p.spacing));
  out.push({
    translate: 'bs.shelf.log.flips',
    with: { rawtext: [yesNo(p.flipSlots), yesNo(p.flipDepth), yesNo(p.flipFacing)] },
  });

  const rules = overrideRuleLines(overrides);
  if (rules.length > 0) {
    out.push(line('bs.shelf.log.items'));
    for (const r of rules) out.push({ text: `§7  ${r}` });
  }
  out.push(line('bs.shelf.log.json'), { text: `§7${JSON.stringify(finalBlockParams(p, base))}` });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------------------------

/** typeId of the item in the player's hand (target of the "this item" adjustment). */
function heldItemId(player: Player): string | undefined {
  try {
    const container = player.getComponent('minecraft:inventory')?.container;
    return container?.getItem(player.selectedSlotIndex)?.typeId;
  } catch {
    return undefined;
  }
}

function openMenu(player: Player, attempt = 0): void {
  const start = loadPose();
  const itemId = heldItemId(player);
  const startOverride = itemId ? loadOverrides()[itemId] : undefined;
  const num = (v: number) => new ObservableNumber(v, { clientWritable: true });
  const bool = (v: boolean) => new ObservableBoolean(v, { clientWritable: true });

  const adjustObs = (a: Adjust) => ({
    rx: num(a.rx),
    ry: num(a.ry),
    rz: num(a.rz),
    rxf: num(a.rxf),
    ryf: num(a.ryf),
    rzf: num(a.rzf),
    scale: num(a.scale),
    px: num(a.px),
    py: num(a.py),
    pz: num(a.pz),
  });
  type AdjustObs = ReturnType<typeof adjustObs>;

  const block = adjustObs(start.block);
  const flat = adjustObs(start.flat);
  const slots = start.slots.map(adjustObs);
  const dirs = start.dirs.map((d) => ({ rot: num(d.rot), x: num(d.x), z: num(d.z) }));
  const spacing = num(start.spacing);
  const flipSlots = bool(start.flipSlots);
  const flipDepth = bool(start.flipDepth);
  const flipFacing = bool(start.flipFacing);
  const logChanges = bool(start.logChanges);
  // adjustment SPECIFIC to the held item (by typeId)
  const item = adjustObs(startOverride?.adj ?? NEUTRAL_ADJUST);
  const itemKindSel = num(Math.max(0, KIND_FROM_SEL.indexOf(startOverride?.kind)));

  const readAdjust = (o: AdjustObs): Adjust => ({
    rx: round(o.rx.getData(), 1),
    ry: round(o.ry.getData(), 1),
    rz: round(o.rz.getData(), 1),
    rxf: round(o.rxf.getData(), 2),
    ryf: round(o.ryf.getData(), 2),
    rzf: round(o.rzf.getData(), 2),
    scale: round(o.scale.getData(), 3),
    px: round(o.px.getData(), 2),
    py: round(o.py.getData(), 2),
    pz: round(o.pz.getData(), 2),
  });
  const read = (): ItemPose => ({
    block: readAdjust(block),
    flat: readAdjust(flat),
    slots: slots.map(readAdjust),
    dirs: dirs.map((d) => ({ rot: round(d.rot.getData(), 1), x: round(d.x.getData(), 2), z: round(d.z.getData(), 2) })),
    spacing: round(spacing.getData(), 2),
    flipSlots: flipSlots.getData(),
    flipDepth: flipDepth.getData(),
    flipFacing: flipFacing.getData(),
    logChanges: logChanges.getData(),
  });

  const setAdjust = (o: AdjustObs, a: Adjust): void => {
    for (const [field] of ADJUST_FIELDS) o[field].setData(a[field]);
  };
  const setAll = (p: ItemPose): void => {
    setAdjust(block, p.block);
    setAdjust(flat, p.flat);
    p.slots.forEach((s, i) => setAdjust(slots[i], s));
    p.dirs.forEach((d, i) => {
      dirs[i].rot.setData(d.rot);
      dirs[i].x.setData(d.x);
      dirs[i].z.setData(d.z);
    });
    spacing.setData(p.spacing);
    flipSlots.setData(p.flipSlots);
    flipDepth.setData(p.flipDepth);
    flipFacing.setData(p.flipFacing);
  };

  /** Saves (or deletes, if back to neutral) the adjustment of the held item. */
  const syncOverride = (): void => {
    if (!itemId) return;
    const adj = readAdjust(item);
    const kind = KIND_FROM_SEL[Math.round(itemKindSel.getData())];
    const next: ItemOverrides = { ...loadOverrides() };
    if (isNeutralAdjust(adj) && !kind) delete next[itemId];
    else next[itemId] = { ...(kind ? { kind } : {}), adj };
    saveOverrides(next);
  };
  const itemState = (): ItemState => ({
    id: itemId,
    adj: readAdjust(item),
    kind: Math.round(itemKindSel.getData()),
  });

  // log: keeps the last reported pose; only what changed since then goes to the chat
  let lastLogged = clonePose(start);
  let lastItem = itemState();
  let logTimer: number | undefined;
  const flushLog = (): void => {
    logTimer = undefined;
    const pose = read();
    const nowItem = itemState();
    const changes = diffMessages(lastLogged, pose, lastItem, nowItem);
    lastLogged = clonePose(pose);
    lastItem = nowItem;
    if (changes.length === 0 || !pose.logChanges) return;
    for (const msg of changes) player.sendMessage(msg);
  };

  // real time: any change schedules ONE application on the next tick
  let pending = false;
  const live = (): void => {
    if (pending) return;
    pending = true;
    system.run(() => {
      pending = false;
      const pose = read();
      savePose(pose);
      syncOverride();
      const count = applyEverywhere(pose);
      console.log(`[shelf-menu] live: ${count} displays updated`);
      // groups several slider movements into a single message
      if (logTimer !== undefined) system.clearRun(logTimer);
      logTimer = system.runTimeout(flushLog, LOG_DELAY_TICKS);
    });
  };
  const adjustAll = [block, flat, item, ...slots].flatMap((o) => Object.values(o));
  const dirAll = dirs.flatMap((d) => [d.rot, d.x, d.z]);
  for (const o of [...adjustAll, ...dirAll, spacing, itemKindSel]) o.subscribe(live);
  for (const o of [flipSlots, flipDepth, flipFacing, logChanges]) o.subscribe(live);

  const form = new CustomForm(player, t('bs.shelf.menu.title')).closeButton();

  /** Precise rotation: coarse (1 degree) + fine (0.05 degree); scale 0.001; position 0.05 pixel. */
  const adjustSection = (header: RawMessage, o: AdjustObs, range = 8): void => {
    form
      .header(header)
      .slider(t('bs.shelf.rot_x'), o.rx, -180, 180, { step: 1 })
      .slider(t('bs.shelf.rot_x_fine'), o.rxf, -5, 5, { step: 0.05, fixedFormatDigits: 2 })
      .slider(t('bs.shelf.rot_y'), o.ry, -180, 180, { step: 1 })
      .slider(t('bs.shelf.rot_y_fine'), o.ryf, -5, 5, { step: 0.05, fixedFormatDigits: 2 })
      .slider(t('bs.shelf.rot_z'), o.rz, -180, 180, { step: 1 })
      .slider(t('bs.shelf.rot_z_fine'), o.rzf, -5, 5, { step: 0.05, fixedFormatDigits: 2 })
      .slider(t('bs.shelf.scale'), o.scale, 0.2, 3, { step: 0.01, description: t('bs.shelf.scale.desc'), fixedFormatDigits: 2 })
      .slider(t('bs.shelf.pos_x'), o.px, -range, range, { step: 0.05, description: t('bs.shelf.pos_x.desc'), fixedFormatDigits: 2 })
      .slider(t('bs.shelf.pos_y'), o.py, -range, range, { step: 0.05, description: t('bs.shelf.pos_y.desc'), fixedFormatDigits: 2 })
      .slider(t('bs.shelf.pos_z'), o.pz, -range, range, { step: 0.05, description: t('bs.shelf.pos_z.desc'), fixedFormatDigits: 2 });
  };

  adjustSection(t('bs.shelf.header.block'), block);
  form.divider();
  adjustSection(t('bs.shelf.header.flat'), flat);

  if (itemId) {
    form
      .divider()
      .header(t('bs.shelf.header.item'))
      .label(itemId)
      .dropdown(t('bs.shelf.item_kind'), itemKindSel, [
        { label: t('bs.shelf.kind.auto'), value: 0 },
        { label: t('bs.shelf.kind.block'), value: 1 },
        { label: t('bs.shelf.kind.flat'), value: 2 },
      ]);
    adjustSection(t('bs.shelf.header.item_adjust'), item);
  } else {
    form.divider().label(t('bs.shelf.item.none'));
  }

  slots.forEach((s, i) => {
    form.divider();
    adjustSection(t(`${SLOT_KEYS[i]}.header`), s, 4);
  });

  form.divider().header(t('bs.shelf.header.dirs')).label(t('bs.shelf.header.dirs.desc'));
  dirs.forEach((d, i) => {
    form
      .header(t(DIR_KEYS[i]))
      .slider(t('bs.shelf.dir.rot'), d.rot, -180, 180, { step: 0.5, fixedFormatDigits: 1 })
      .slider(t('bs.shelf.pos_x'), d.x, -8, 8, { step: 0.05, fixedFormatDigits: 2 })
      .slider(t('bs.shelf.pos_z'), d.z, -8, 8, { step: 0.05, fixedFormatDigits: 2 });
  });

  form
    .divider()
    .header(t('bs.shelf.header.spacing'))
    .slider(t('bs.shelf.spacing'), spacing, -4, 4, { step: 0.05, description: t('bs.shelf.spacing.desc'), fixedFormatDigits: 2 })
    .divider()
    .header(t('bs.shelf.header.fix'))
    .toggle(t('bs.shelf.flip_slots'), flipSlots, { description: t('bs.shelf.flip_slots.desc') })
    .toggle(t('bs.shelf.flip_depth'), flipDepth, { description: t('bs.shelf.flip_depth.desc') })
    .toggle(t('bs.shelf.flip_facing'), flipFacing, { description: t('bs.shelf.flip_facing.desc') })
    .divider()
    .header(t('bs.shelf.header.log'))
    .toggle(t('bs.shelf.log_changes'), logChanges, { description: t('bs.shelf.log_changes.desc') })
    .spacer()
    .button(t('bs.shelf.button.reset'), () => setAll(clonePose(DEFAULT_POSE)))
    .show()
    .then((reason) => {
      if (reason === DataDrivenScreenClosedReason.UserBusy) {
        // the chat was open (the command was typed in it): try again
        if (attempt < MAX_TRIES) {
          if (attempt === 0) player.sendMessage(line('bs.shelf.msg.close_chat'));
          system.runTimeout(() => openMenu(player, attempt + 1), 20);
        } else {
          player.sendMessage(line('bs.shelf.msg.failed'));
        }
        return;
      }
      if (logTimer !== undefined) system.clearRun(logTimer);
      const pose = read();
      savePose(pose);
      syncOverride();
      applyEverywhere(pose);
      console.log(`[shelf-menu] final pose ${JSON.stringify(pose)}`);
      if (pose.logChanges) {
        for (const msg of summaryMessages(pose, currentPlacement(), loadOverrides())) player.sendMessage(msg);
      }
    })
    .catch((e) => {
      console.warn(`[shelf] menu error: ${e}`);
      player.sendMessage(line('bs.shelf.msg.error', String(e)));
    });
}

export function registerShelfMenu(registry: CustomCommandRegistry): void {
  registry.registerCommand(
    {
      name: 'bs:shelfmenu',
      description: 'bs.shelf.command.menu',
      permissionLevel: CommandPermissionLevel.GameDirectors,
    },
    (origin: CustomCommandOrigin) => {
      const source = origin.sourceEntity;
      if (!(source instanceof Player)) {
        return { status: CustomCommandStatus.Failure, message: 'bs.shelf.msg.player_only' };
      }
      system.run(() => openMenu(source));
      return { status: CustomCommandStatus.Success, message: 'bs.shelf.msg.opening' };
    },
  );
}
