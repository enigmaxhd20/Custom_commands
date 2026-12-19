import {
  CommandPermissionLevel,
  CustomCommandOrigin,
  CustomCommandRegistry,
  CustomCommandStatus,
  ItemStack,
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
import {
  ITEM_VISUALS,
  ItemVisual,
  Trim,
  groupBase,
  groupNames,
  groupOf,
  visualBase,
} from './shelfItemRules';
import {
  Adjust,
  DEFAULT_POSE,
  ItemOverrides,
  ItemPose,
  NEUTRAL_ADJUST,
  applyPose,
  clonePose,
  isNeutralAdjust,
  loadOverrides,
  loadPose,
  refreshDisplayItem,
  saveOverrides,
  savePose,
  sumAdjust,
  trimAdjust,
  visualOf,
} from './shelfPose';

/**
 * Calibration menu (data-driven UI / ore ui):  /bs:shelfmenu
 *
 * Hold the item you want to calibrate and open the menu. It shows ONLY what affects that item:
 *   1. its visual (item / block / hand_equipped)   - every item drawn that way
 *   2. its group from shelfItems.json (pickaxes...) - every item of the group
 *   3. the item itself                              - just that item
 * Without an item in hand the three visuals are shown. Everything applies live. When the menu is
 * closed, the chat prints the final values as JSON to paste into shelfItems.json.
 * Requires @minecraft/server-ui beta/preview (DDUI is experimental).
 */

const DIMENSIONS = ['overworld', 'nether', 'the_end'];
const MAX_TRIES = 6;
const LOG_DELAY_TICKS = 10;

const t = (key: string): RawMessage => ({ translate: key });
const round = (n: number, digits = 2): number =>
  Math.round(n * 10 ** digits) / 10 ** digits;
const line = (key: string, ...args: string[]): RawMessage => ({
  translate: key,
  with: args,
});

const FIELDS: [keyof Adjust, string][] = [
  ['rx', 'bs.shelf.rot_x'],
  ['ry', 'bs.shelf.rot_y'],
  ['rz', 'bs.shelf.rot_z'],
  ['scale', 'bs.shelf.scale'],
  ['px', 'bs.shelf.pos_x'],
  ['py', 'bs.shelf.pos_y'],
  ['pz', 'bs.shelf.pos_z'],
];

/** Updates every loaded display. `refresh`: also recomputes the visual/group of each item. */
function applyEverywhere(pose: ItemPose, refresh = false): void {
  for (const id of DIMENSIONS) {
    for (const entity of world
      .getDimension(id)
      .getEntities({ type: DISPLAY_ID })) {
      if (refresh) refreshDisplayItem(entity);
      applyPose(entity, pose);
    }
  }
}

function heldItem(player: Player): ItemStack | undefined {
  try {
    return player
      .getComponent('minecraft:inventory')
      ?.container?.getItem(player.selectedSlotIndex);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// Final values (JSON to paste)
// ---------------------------------------------------------------------------------------------

/** JSON base + menu adjustment = the final values for shelfItems.json. */
function finalTrim(base: Trim, a: Adjust): Record<string, unknown> {
  return {
    rotation: [0, 1, 2].map((i) =>
      round(base.rotation[i] + [a.rx, a.ry, a.rz][i], 2),
    ),
    scale: round(base.scale * a.scale, 3),
    offset: [0, 1, 2].map((i) =>
      round(base.offset[i] + [a.px, a.py, a.pz][i], 2),
    ),
  };
}

// ---------------------------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------------------------

interface Section {
  /** Key used in the chat log. */
  key: string;
  header: RawMessage;
  obs: AdjustObs;
  /** Shown only while the dropdown points at it. */
  visible: ObservableBoolean;
}

const num = (v: number) => new ObservableNumber(v, { clientWritable: true });

/** Each value has a COARSE slider and a FINE slider; the value is coarse + fine. */
interface Spec {
  min: number;
  max: number;
  step: number;
  fine: number;
  fineStep: number;
  digits: number;
  desc?: string;
}
const ROT: Spec = {
  min: -180,
  max: 180,
  step: 1,
  fine: 5,
  fineStep: 0.05,
  digits: 2,
};
const POS: Spec = {
  min: -8,
  max: 8,
  step: 0.25,
  fine: 0.5,
  fineStep: 0.01,
  digits: 3,
};
const SPECS: Record<keyof Adjust, Spec> = {
  rx: ROT,
  ry: ROT,
  rz: ROT,
  scale: {
    min: 0.2,
    max: 3,
    step: 0.05,
    fine: 0.05,
    fineStep: 0.001,
    digits: 3,
  },
  px: { ...POS, desc: 'bs.shelf.pos_x.desc' },
  py: { ...POS, desc: 'bs.shelf.pos_y.desc' },
  pz: { ...POS, desc: 'bs.shelf.pos_z.desc' },
};

interface Pair {
  coarse: ObservableNumber;
  fine: ObservableNumber;
}
type AdjustObs = Record<keyof Adjust, Pair>;

const pair = (v: number, spec: Spec): Pair => {
  const coarse = Math.min(
    spec.max,
    Math.max(spec.min, Math.round(v / spec.step) * spec.step),
  );
  return { coarse: num(coarse), fine: num(round(v - coarse, 4)) };
};
const adjustObs = (a: Adjust): AdjustObs =>
  Object.fromEntries(
    FIELDS.map(([f]) => [f, pair(a[f], SPECS[f])]),
  ) as unknown as AdjustObs;

const valueOf = (p: Pair, spec: Spec): number =>
  round(p.coarse.getData() + p.fine.getData(), spec.digits);
const readAdjust = (o: AdjustObs): Adjust =>
  Object.fromEntries(
    FIELDS.map(([f]) => [f, valueOf(o[f], SPECS[f])]),
  ) as unknown as Adjust;
const writeAdjust = (o: AdjustObs, a: Adjust): void => {
  for (const [f] of FIELDS) {
    const p = pair(a[f], SPECS[f]);
    o[f].coarse.setData(p.coarse.getData());
    o[f].fine.setData(p.fine.getData());
  }
};

function openMenu(player: Player, attempt = 0): void {
  const start = loadPose();
  const held = heldItem(player);
  const itemId = held?.typeId;
  const startOverrides = loadOverrides();
  const heldGroup = held ? groupOf(held)?.name : undefined;
  const heldVisual = held ? visualOf(held) : undefined;

  // ---- every calibration the menu can edit; a dropdown picks which ones are shown
  const mk = (key: string, header: RawMessage, adj: Adjust): Section => ({
    key,
    header,
    obs: adjustObs(adj),
    visible: new ObservableBoolean(false, { clientWritable: true }),
  });
  const visualSections = new Map<ItemVisual, Section>(
    ITEM_VISUALS.map((v) => [
      v,
      mk(`visual.${v}`, t(`bs.shelf.visual.${v}.header`), start.visuals[v]),
    ]),
  );
  const groupSections = new Map<string, Section>(
    groupNames().map((g) => [
      g,
      mk(
        `group.${g}`,
        line('bs.shelf.header.group', g),
        start.groups[g] ?? NEUTRAL_ADJUST,
      ),
    ]),
  );
  const itemIds = [
    ...new Set([...(itemId ? [itemId] : []), ...Object.keys(startOverrides)]),
  ].slice(0, 12);
  const itemSections = new Map<string, Section>(
    itemIds.map((id) => [
      id,
      mk(
        `item.${id}`,
        line('bs.shelf.header.item_adjust', id),
        startOverrides[id]?.adj ?? NEUTRAL_ADJUST,
      ),
    ]),
  );
  const sections = [
    ...visualSections.values(),
    ...groupSections.values(),
    ...itemSections.values(),
  ];

  // ---- targets of the "Calibrate" dropdown
  const targets: { label: RawMessage; sections: Section[]; held?: boolean }[] =
    [];
  if (held && itemId && heldVisual) {
    targets.push({
      label: line('bs.shelf.target.held', itemId),
      held: true,
      // ONLY its own calibration: the group (pickaxes, axes...) or, without a group, the item itself.
      // The shared visual is a separate target, so calibrating a pickaxe never moves the axes.
      sections: [
        heldGroup
          ? (groupSections.get(heldGroup) as Section)
          : (itemSections.get(itemId) as Section),
      ],
    });
  }
  for (const v of ITEM_VISUALS)
    targets.push({
      label: line('bs.shelf.target.visual', String(v)),
      sections: [visualSections.get(v) as Section],
    });
  for (const [g, s] of groupSections)
    targets.push({ label: line('bs.shelf.target.group', g), sections: [s] });
  for (const [id, s] of itemSections)
    if (!(id === itemId && !heldGroup))
      targets.push({ label: line('bs.shelf.target.item', id), sections: [s] });

  const target = num(0);
  const heldVisible = new ObservableBoolean(targets[0]?.held === true, {
    clientWritable: true,
  });
  const showTarget = (): void => {
    const cur = targets[Math.round(target.getData())] ?? targets[0];
    for (const s of sections) s.visible.setData(cur.sections.includes(s));
    heldVisible.setData(cur.held === true);
  };
  showTarget();

  // visual forced for the held item: 0 = automatic, 1..3 = ITEM_VISUALS[n - 1]
  const forcedVisual = num(
    itemId && startOverrides[itemId]?.visual
      ? ITEM_VISUALS.indexOf(startOverrides[itemId].visual as ItemVisual) + 1
      : 0,
  );
  const readForced = (): ItemVisual | undefined =>
    ITEM_VISUALS[Math.round(forcedVisual.getData()) - 1];
  const spacing = num(start.spacing);
  const logChanges = new ObservableBoolean(start.logChanges, {
    clientWritable: true,
  });
  const flipSlots = new ObservableBoolean(start.flipSlots, {
    clientWritable: true,
  });
  const flipFacing = new ObservableBoolean(start.flipFacing, {
    clientWritable: true,
  });

  const read = (): ItemPose => {
    const pose = clonePose(start);
    for (const [v, s] of visualSections) pose.visuals[v] = readAdjust(s.obs);
    for (const [g, s] of groupSections) {
      const adj = readAdjust(s.obs);
      if (isNeutralAdjust(adj)) delete pose.groups[g];
      else pose.groups[g] = adj;
    }
    pose.spacing = round(spacing.getData(), 2);
    pose.flipSlots = flipSlots.getData();
    pose.flipFacing = flipFacing.getData();
    pose.logChanges = logChanges.getData();
    return pose;
  };

  const syncOverrides = (): void => {
    const next: ItemOverrides = { ...loadOverrides() };
    for (const [id, s] of itemSections) {
      const adj = readAdjust(s.obs);
      const visual = id === itemId ? readForced() : next[id]?.visual;
      if (isNeutralAdjust(adj) && !visual) delete next[id];
      else next[id] = { adj, visual };
    }
    saveOverrides(next);
  };

  // ---- log: only what changed, grouped by section
  type Row = { section: RawMessage; label: string; value: string };
  const snapshot = (): Map<string, Row> => {
    const out = new Map<string, Row>();
    for (const s of sections) {
      const adj = readAdjust(s.obs);
      for (const [field, label] of FIELDS)
        out.set(`${s.key}.${field}`, {
          section: s.header,
          label,
          value: String(adj[field]),
        });
    }
    out.set('spacing', {
      section: t('bs.shelf.header.spacing'),
      label: 'bs.shelf.spacing',
      value: String(round(spacing.getData(), 2)),
    });
    out.set('forced', {
      section: t('bs.shelf.header.item'),
      label: 'bs.shelf.item_visual',
      value: String(readForced() ?? 'auto'),
    });
    return out;
  };
  let lastLogged = snapshot();
  let logTimer: number | undefined;
  const flushLog = (): void => {
    logTimer = undefined;
    const now = snapshot();
    const bySection = new Map<
      string,
      { header: RawMessage; rows: RawMessage[] }
    >();
    for (const [id, cur] of now) {
      const old = lastLogged.get(id);
      if (!old || old.value === cur.value) continue;
      const k = JSON.stringify(cur.section);
      const entry = bySection.get(k) ?? { header: cur.section, rows: [] };
      entry.rows.push({
        translate: 'bs.shelf.log.change',
        with: {
          rawtext: [t(cur.label), { text: old.value }, { text: cur.value }],
        },
      });
      bySection.set(k, entry);
    }
    lastLogged = now;
    if (bySection.size === 0 || !logChanges.getData()) return;
    player.sendMessage(t('bs.shelf.log.batch'));
    for (const { header, rows } of bySection.values()) {
      player.sendMessage({
        translate: 'bs.shelf.log.group',
        with: { rawtext: [header] },
      });
      for (const r of rows) player.sendMessage(r);
    }
  };

  // ---- real time: any change schedules ONE application on the next tick
  let pending = false;
  const live = (): void => {
    if (pending) return;
    pending = true;
    system.run(() => {
      pending = false;
      const pose = read();
      savePose(pose);
      syncOverrides();
      applyEverywhere(pose, true);
      if (logTimer !== undefined) system.clearRun(logTimer);
      logTimer = system.runTimeout(flushLog, LOG_DELAY_TICKS);
    });
  };
  for (const s of sections) {
    for (const p of Object.values(s.obs)) {
      p.coarse.subscribe(live);
      p.fine.subscribe(live);
    }
  }
  for (const o of [spacing, forcedVisual]) o.subscribe(live);
  for (const o of [logChanges, flipSlots, flipFacing]) o.subscribe(live);
  target.subscribe(showTarget);

  const form = new CustomForm(player, t('bs.shelf.menu.title')).closeButton();

  const adjustSection = (s: Section): void => {
    const visible = s.visible;
    form.divider({ visible }).header(s.header, { visible });
    for (const [field, label] of FIELDS) {
      const spec = SPECS[field];
      const p = s.obs[field];
      const description = spec.desc ? t(spec.desc) : undefined;
      form
        .slider(t(label), p.coarse, spec.min, spec.max, {
          step: spec.step,
          description,
          fixedFormatDigits: 2,
          visible,
        })
        .slider(
          { translate: 'bs.shelf.fine', with: { rawtext: [t(label)] } },
          p.fine,
          -spec.fine,
          spec.fine,
          {
            step: spec.fineStep,
            fixedFormatDigits: spec.digits,
            visible,
          },
        );
    }
    form.button(
      t('bs.shelf.button.reset_section'),
      () => writeAdjust(s.obs, NEUTRAL_ADJUST),
      { visible },
    );
  };

  // ---- undo and bookmark: values as they were when the menu opened / at the last bookmark
  type Memory = { adj: Adjust[]; spacing: number; forced: number };
  const capture = (): Memory => ({
    adj: sections.map((s) => readAdjust(s.obs)),
    spacing: spacing.getData(),
    forced: forcedVisual.getData(),
  });
  const restore = (m: Memory): void => {
    sections.forEach((s, i) => writeAdjust(s.obs, m.adj[i]));
    spacing.setData(m.spacing);
    forcedVisual.setData(m.forced);
  };
  const opened = capture();
  let bookmark = opened;

  // ---- export: the final settings (JSON base + menu adjustments) as ready-to-merge JSON
  interface Entry {
    title: RawMessage;
    json: Record<string, unknown>;
    trim: Record<string, unknown>;
    note?: RawMessage;
  }
  const buildExport = (): {
    visuals: Record<string, unknown>;
    groups: Record<string, unknown>[];
    entries: Entry[];
  } => {
    const visuals: Record<string, unknown> = {};
    const groups: Record<string, unknown>[] = [];
    const entries: Entry[] = [];

    for (const [v, s] of visualSections) {
      const adj = readAdjust(s.obs);
      if (isNeutralAdjust(adj)) continue;
      const trim = finalTrim(visualBase(v), adj);
      visuals[v] = trim;
      entries.push({
        title: line('bs.shelf.log.sec_visual', v),
        json: trim,
        trim,
      });
    }

    // an item that belongs to a group is calibrated through its GROUP; only items without a group
    // (or with a forced visual) become a new group, placed first (the first matching group wins)
    const folded = new Map<string, { adj: Adjust; items: string[] }>();
    const standalone: {
      id: string;
      adj: Adjust;
      visual?: ItemVisual;
      base: Adjust;
    }[] = [];
    for (const [id, s] of itemSections) {
      const adj = readAdjust(s.obs);
      const visual = id === itemId ? readForced() : loadOverrides()[id]?.visual;
      if (isNeutralAdjust(adj) && !visual) continue;
      let gname: string | undefined;
      try {
        gname = groupOf(new ItemStack(id, 1))?.name;
      } catch {
        gname = undefined;
      }
      if (gname && !visual) {
        const cur = folded.get(gname) ?? { adj: NEUTRAL_ADJUST, items: [] };
        folded.set(gname, {
          adj: sumAdjust(cur.adj, adj),
          items: [...cur.items, id],
        });
      } else {
        standalone.push({
          id,
          adj,
          visual,
          base: gname ? trimAdjust(groupBase(gname)) : NEUTRAL_ADJUST,
        });
      }
    }

    for (const [g, s] of groupSections) {
      const extra = folded.get(g);
      const adj = sumAdjust(readAdjust(s.obs), extra?.adj);
      if (isNeutralAdjust(adj)) continue;
      const trim = finalTrim(groupBase(g), adj);
      groups.push({ name: g, ...trim });
      entries.push({
        title: line('bs.shelf.log.sec_group', g),
        json: { name: g, ...trim },
        trim,
        note: extra
          ? line('bs.shelf.log.note_folded', extra.items.join(', '))
          : undefined,
      });
    }
    for (const { id, adj, visual, base } of standalone) {
      const trim = finalTrim(
        { rotation: [0, 0, 0], scale: 1, offset: [0, 0, 0] },
        sumAdjust(base, adj),
      );
      const json = {
        name: id.split(':')[1] ?? id,
        ids: [id],
        ...(visual ? { visual } : {}),
        ...trim,
      };
      groups.unshift(json);
      entries.push({ title: line('bs.shelf.log.sec_new', id), json, trim });
    }
    return { visuals, groups, entries };
  };

  const fmt = (v: unknown): string => JSON.stringify(v).replace(/,/g, ', ');

  /** Chat + content log. Merge it into shelfItems.json with tools/apply_calibration.py (or paste by hand). */
  const sendExport = (): void => {
    const data = buildExport();
    if (data.entries.length === 0) {
      player.sendMessage(t('bs.shelf.log.nothing'));
      return;
    }
    player.sendMessage(t('bs.shelf.log.title'));
    player.sendMessage(
      itemId
        ? line(
            'bs.shelf.log.item',
            itemId,
            String(heldVisual),
            heldGroup ?? '-',
          )
        : t('bs.shelf.log.no_item'),
    );
    for (const e of data.entries) {
      player.sendMessage(e.title);
      player.sendMessage(
        line(
          'bs.shelf.log.values',
          fmt(e.trim.rotation),
          String(e.trim.scale),
          fmt(e.trim.offset),
        ),
      );
      if (e.note) player.sendMessage(e.note);
    }
    const full = JSON.stringify({ visuals: data.visuals, groups: data.groups });
    player.sendMessage(t('bs.shelf.log.merge_hint'));
    player.sendMessage({ text: `§8[shelf-export] ${full}` });
    console.warn(`[shelf-export] ${full}`);
  };

  /** Everything saved in the world goes back to zero (use it after merging into shelfItems.json). */
  const clearSaved = (): void => {
    for (const s of sections) writeAdjust(s.obs, NEUTRAL_ADJUST);
    forcedVisual.setData(0);
    player.sendMessage(t('bs.shelf.msg.cleared'));
  };

  form
    .label(t('bs.shelf.menu.tip'))
    .divider()
    .header(t('bs.shelf.header.target'))
    .dropdown(
      t('bs.shelf.target'),
      target,
      targets.map((x, i) => ({ label: x.label, value: i })),
    );
  if (itemId && heldVisual) {
    form
      .label(
        line('bs.shelf.menu.current', String(heldVisual), heldGroup ?? '-'),
        { visible: heldVisible },
      )
      .dropdown(
        t('bs.shelf.item_visual'),
        forcedVisual,
        [
          { label: t('bs.shelf.visual.auto'), value: 0 },
          ...ITEM_VISUALS.map((v, i) => ({
            label: t(`bs.shelf.visual.${v}`),
            value: i + 1,
          })),
        ],
        { visible: heldVisible },
      );
  } else {
    form.label(t('bs.shelf.item.none'));
  }
  for (const s of sections) adjustSection(s);
  form
    .divider()
    .header(t('bs.shelf.header.spacing'))
    .slider(t('bs.shelf.spacing'), spacing, -4, 4, {
      step: 0.05,
      description: t('bs.shelf.spacing.desc'),
      fixedFormatDigits: 2,
    })
    .divider()
    .header(t('bs.shelf.header.fix'))
    .toggle(t('bs.shelf.flip_slots'), flipSlots, {
      description: t('bs.shelf.flip_slots.desc'),
    })
    .toggle(t('bs.shelf.flip_facing'), flipFacing, {
      description: t('bs.shelf.flip_facing.desc'),
    })
    .divider()
    .toggle(t('bs.shelf.log_changes'), logChanges, {
      description: t('bs.shelf.log_changes.desc'),
    })
    .spacer()
    .button(t('bs.shelf.button.bookmark'), () => {
      bookmark = capture();
      player.sendMessage(t('bs.shelf.msg.bookmark'));
    })
    .button(t('bs.shelf.button.back_bookmark'), () => restore(bookmark))
    .button(t('bs.shelf.button.undo'), () => restore(opened))
    .divider()
    .button(t('bs.shelf.button.export'), () => sendExport())
    .button(t('bs.shelf.button.clear_saved'), () => clearSaved())
    .show()
    .then((reason) => {
      if (reason === DataDrivenScreenClosedReason.UserBusy) {
        // the chat was open (the command was typed in it): try again
        if (attempt < MAX_TRIES) {
          if (attempt === 0) player.sendMessage(t('bs.shelf.msg.close_chat'));
          system.runTimeout(() => openMenu(player, attempt + 1), 20);
        } else {
          player.sendMessage(t('bs.shelf.msg.failed'));
        }
        return;
      }
      if (logTimer !== undefined) system.clearRun(logTimer);
      const pose = read();
      savePose(pose);
      syncOverrides();
      applyEverywhere(pose, true);
      if (!pose.logChanges) return;

      sendExport();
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
        return {
          status: CustomCommandStatus.Failure,
          message: 'bs.shelf.msg.player_only',
        };
      }
      system.run(() => openMenu(source));
      return {
        status: CustomCommandStatus.Success,
        message: 'bs.shelf.msg.opening',
      };
    },
  );
}
