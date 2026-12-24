import {
  system,
  world,
  Player,
  Dimension,
  CommandPermissionLevel,
  CustomCommandParamType,
  CustomCommandStatus,
} from '@minecraft/server';
import {
  CustomForm,
  DataDrivenScreenClosedReason,
  ObservableBoolean,
  ObservableNumber,
  ObservableString,
  ObservableUIRawMessage,
  UIRawMessage,
} from '@minecraft/server-ui';
import {
  Saved,
  Step,
  blockAllowed,
  canUse,
  cleanName,
  coords,
  dimName,
  listDimensions,
  shortDim,
  escapeCommand,
  execute,
  isAdmin,
  stopRuns,
  trigger,
  findByItem,
  itemMode,
  toggleLoop,
  ItemMode,
  ITEM_MODES,
  ITEM_INTERVAL,
  getSteps,
  itemExists,
  loadAll,
  normalizeItem,
  parsePos,
  readList,
  repeatError,
  writeList,
  saveAll,
  splitCommands,
  upsert,
  usage,
  EVENT_TYPES,
  EventConfig,
  EventType,
  hasInfinite,
  stepTags,
} from './logic';
import './events';
import examples from './examples.json';
/**
 * @author Enigmaxhd20
 * @since 2026-12-22
 * @license GPL-3.0-only
 */
// closes the current form and opens the next one on the following tick
const open = (form: CustomForm, next: () => void) => {
  form.close();
  system.run(next);
};

const fail = (e: unknown) => console.error('[bs:menu]', e);
const cw = { clientWritable: true };

// shows the form; if the player closes it (X / ESC), calls onClose
const show = (form: CustomForm, onClose?: () => void, retries = 5): void => {
  form
    .show()
    .then((reason) => {
      if (reason === DataDrivenScreenClosedReason.UserBusy && retries > 0) {
        system.runTimeout(() => show(form, onClose, retries - 1), 10);
      } else if (
        reason === DataDrivenScreenClosedReason.ClientClosed &&
        onClose
      ) {
        system.runTimeout(onClose, 5);
      }
    })
    .catch(fail);
};

// groups by category (empty = uncategorized, goes last)
const byCategory = (list: Saved[]): [string, Saved[]][] => {
  const groups = new Map<string, Saved[]>();
  for (const c of list) {
    const key = (c.category ?? '').trim();
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  return [...groups].sort(([a], [b]) => {
    if (a === '') return 1;
    if (b === '') return -1;
    return a.localeCompare(b);
  });
};

const categoryKey = (c: Saved) => (c.category ?? '').trim();

// one button per category; each one opens its own menu
function categoryButtons(
  form: CustomForm,
  list: Saved[],
  openCategory: (key: string) => void,
) {
  for (const [key, items] of byCategory(list)) {
    const count = ` (${items.length})`;
    form.button(
      key
        ? `${key}${count}`
        : { rawtext: [{ translate: 'menu.no_category' }, { text: count }] },
      () => open(form, () => openCategory(key)),
    );
  }
}

// ---------- main menu ----------
type Kind = Saved['kind'];

// operators manage each kind in its own hub; players only see what they can use
function showMain(player: Player) {
  const form = new CustomForm(player, { translate: 'menu.title' });
  form.closeButton();

  if (isAdmin(player)) {
    form
      .button({ translate: 'menu.create_command' }, () =>
        open(form, () => showHub(player, 'command')),
      )
      .button({ translate: 'menu.create_teleport' }, () =>
        open(form, () => showHub(player, 'teleport')),
      )
      .button({ translate: 'menu.create_event' }, () =>
        open(form, () => showHub(player, 'event')),
      );
  } else {
    form
      .button({ translate: 'menu.list' }, () =>
        open(form, () => showList(player)),
      )
      .button({ translate: 'menu.areas' }, () =>
        open(form, () => showAreas(player)),
      );
  }

  form.show().catch(fail);
}

// drafts, saved entries and "create new" of one kind
function showHub(player: Player, kind: Kind) {
  if (!isAdmin(player)) return showMain(player);
  const form = new CustomForm(player, { translate: `menu.create_${kind}` });
  const count = loadDrafts(player).filter((s) => draftKind(s) === kind).length;

  form
    .closeButton()
    .button(
      { rawtext: [{ translate: 'menu.drafts' }, { text: ` (${count})` }] },
      () => open(form, () => showDrafts(player, kind)),
    )
    .button({ translate: 'menu.show_saved' }, () =>
      open(form, () => {
        if (kind === 'command') showList(player);
        else if (kind === 'teleport') showAreas(player);
        else showEvents(player);
      }),
    )
    .button({ translate: 'menu.create_new' }, () => {
      // unfinished work is in the drafts list
      drafts.delete(player.id);
      if (kind === 'event') drafts.set(player.id, newEventDraft());
      open(form, () => {
        if (kind === 'teleport') showCreateTeleport(player);
        else showBuilder(player);
      });
    })
    .divider()
    .button({ translate: 'menu.back' }, () =>
      open(form, () => showMain(player)),
    )
    .show()
    .catch(fail);
}

// ---------- teleports: categories, then the items in each one ----------
// category undefined = category screen ('' = uncategorized)
function showAreas(player: Player, category?: string) {
  const all = loadAll().filter(
    (c) => c.kind === 'teleport' && canUse(player, c),
  );
  const items = all.filter((c) => categoryKey(c) === category);
  // a category that became empty goes back to the category screen
  const inside = category !== undefined && items.length > 0;
  const form = new CustomForm(
    player,
    inside && category ? category : { translate: 'menu.areas_title' },
  );
  form.closeButton().spacer();

  if (!all.length) form.label({ translate: 'menu.no_areas' });

  if (!inside) {
    categoryButtons(form, all, (key) => showAreas(player, key));
  } else {
    for (const a of items) {
      form
        .label(
          isAdmin(player)
            ? `§l${a.name}§r\n§7${coords(a)}\n§8${usage(a)}`
            : `§l${a.name}§r`,
        )
        .button({ translate: 'menu.teleport_here' }, () => {
          form.close();
          trigger(a, player, [player], player.dimension);
        });
      if (isAdmin(player)) {
        form.button({ translate: 'menu.open' }, () =>
          open(form, () => showDetail(player, a, 'areas')),
        );
      }
      form.spacer().divider();
    }
  }

  form
    .button({ translate: 'menu.back' }, () =>
      open(form, () =>
        inside ? showAreas(player) : showHub(player, 'teleport'),
      ),
    )
    .show()
    .catch(fail);
}

// ---------- commands: categories, then the items in each one ----------
function showList(player: Player, category?: string) {
  const all = loadAll().filter(
    (c) => c.kind === 'command' && canUse(player, c),
  );
  const items = all.filter((c) => categoryKey(c) === category);
  const inside = category !== undefined && items.length > 0;
  const form = new CustomForm(
    player,
    inside && category ? category : { translate: 'menu.list_title' },
  );
  form.closeButton().spacer();

  if (!all.length) form.label({ translate: 'menu.empty' });

  if (!inside) {
    categoryButtons(form, all, (key) => showList(player, key));
  } else {
    for (const c of items) {
      form.button(c.name, () =>
        open(form, () => showDetail(player, c, 'list')),
      );
    }
  }

  form
    .button({ translate: 'menu.back' }, () =>
      open(form, () =>
        inside ? showList(player) : showHub(player, 'command'),
      ),
    )
    .show()
    .catch(fail);
}

// ---------- events: separate from the saved commands ----------
const eventText = (type: EventType): UIRawMessage => ({
  translate: `menu.event_${type}`,
});

function showEvents(player: Player) {
  if (!isAdmin(player)) return;
  const list = loadAll().filter((c) => c.kind === 'event');
  const form = new CustomForm(player, { translate: 'menu.events' });
  form.closeButton().spacer();
  if (!list.length) form.label({ translate: 'menu.events_empty' });

  for (const c of list) {
    const on = c.event?.enabled !== false;
    form
      .label({
        rawtext: [
          { text: `§l${c.name}§r\n` },
          eventText(c.event?.type ?? 'blockBreak'),
          { text: ' - ' },
          { translate: on ? 'menu.event_on' : 'menu.event_off' },
        ],
      })
      .button({ translate: 'menu.open' }, () =>
        open(form, () => showDetail(player, c, 'events')),
      )
      .button(
        { translate: on ? 'menu.event_disable' : 'menu.event_enable' },
        () => {
          if (c.event) upsert({ ...c, event: { ...c.event, enabled: !on } });
          if (on) stopRuns(c.name); // turning it off also ends its loops
          open(form, () => showEvents(player));
        },
      )
      .divider();
  }

  form
    .button({ translate: 'menu.back' }, () =>
      open(form, () => showHub(player, 'event')),
    )
    .show()
    .catch(fail);
}

// ---------- details ----------
// section title between two lines, with space around it
const section = (form: CustomForm, title: string) =>
  form.spacer().divider().header({ translate: title }).divider();

// one line per item, each starting with a dash
const item = (form: CustomForm, key: string, value?: string) =>
  form.label({
    rawtext: [
      { text: '- ' },
      { translate: key, with: value === undefined ? [] : [value] },
    ],
  });

function showInfo(form: CustomForm, c: Saved) {
  if (c.kind === 'teleport') {
    section(form, 'menu.info_location');
    form.label(`- ${coords(c)}`);
  } else {
    section(form, 'menu.steps_header');
    getSteps(c).forEach((s, i) => {
      const tags = stepTags(s).join(' - ');
      if (i > 0) form.spacer();
      form.label(`§l${i + 1}.§r /${s.cmd}${tags ? `\n§7- ${tags}` : ''}`);
    });
  }

  if (c.event) {
    const e = c.event;
    section(form, 'menu.event_header');
    form.label({ rawtext: [{ text: '- ' }, eventText(e.type)] });
    item(form, e.enabled === false ? 'menu.event_off' : 'menu.event_on');
    if (e.target) item(form, 'menu.info_target', e.target);
    if (e.held) item(form, 'menu.info_held', e.held);
    if (e.tag) item(form, 'menu.info_tag', e.tag);
    if (e.dim) item(form, 'menu.info_dim', dimName(e.dim));
    if (e.sneaking) item(form, `menu.info_sneak_${e.sneaking}`);
    item(form, 'menu.info_chance', String(e.chance ?? 100));
  }

  section(form, 'menu.info_usage');
  form.label(`- ${usage(c)}`);
  if (c.item) item(form, 'menu.item_label', c.item);

  section(form, 'menu.info_settings');
  const category = c.category?.trim();
  if (category) item(form, 'menu.category_label', category);
  if (c.kind !== 'event') {
    item(form, c.everyone ? 'menu.access_all' : 'menu.access_admin');
    item(form, blockAllowed(c) ? 'menu.block_on' : 'menu.block_off');
  }
  item(form, c.feedback === false ? 'menu.feedback_off' : 'menu.feedback_on');
  if (c.kind !== 'teleport') {
    item(form, c.chain ? 'menu.chain_on' : 'menu.chain_off');
  }
  if (c.cooldown) item(form, 'menu.info_cooldown', String(c.cooldown));
  form.divider();
}

type From = 'list' | 'areas' | 'events';

function showDetail(player: Player, c: Saved, from: From) {
  const back = () =>
    from === 'events'
      ? showEvents(player)
      : from === 'areas'
        ? showAreas(player, categoryKey(c))
        : showList(player, categoryKey(c));
  const form = new CustomForm(player, c.name);

  form.closeButton().spacer();
  if (isAdmin(player)) showInfo(form, c);

  form.spacer().button({ translate: 'menu.run' }, () => {
    form.close();
    trigger(c, player, [player], player.dimension);
  });

  if (hasInfinite(c)) {
    form.button({ translate: 'menu.stop' }, () => {
      // regular players stop only what they started
      stopRuns(c.name, isAdmin(player) ? undefined : player.id);
      open(form, () => showDetail(player, c, from));
    });
  }

  if (isAdmin(player)) {
    if (c.kind !== 'teleport') {
      form.button({ translate: 'menu.edit' }, () => {
        if (drafts.get(player.id)?.original !== c.name) {
          drafts.set(player.id, newDraft(c));
        }
        open(form, () => showBuilder(player));
      });
      form.button({ translate: 'menu.duplicate' }, () => {
        drafts.set(player.id, {
          ...newDraft(c),
          name: `${c.name}_copy`,
          item: '', // an item can only have one command
          original: undefined,
          initial: '', // closing always asks whether to save
        });
        open(form, () => showBuilder(player));
      });
    }
    if (c.kind === 'teleport') {
      form.button({ translate: 'menu.edit' }, () =>
        open(form, () => showCreateTeleport(player, teleportDraft(c))),
      );
    }
    form.button({ translate: 'menu.delete_one' }, () =>
      open(form, () => confirmDelete(player, c, from)),
    );
  }

  form
    .button({ translate: 'menu.back' }, () => open(form, back))
    .show()
    .catch(fail);
}

// removes the entry, checks it is really gone and reports any failure
function deleteEntry(player: Player, name: string) {
  try {
    saveAll(loadAll().filter((s) => s.name !== name));
    if (loadAll().some((s) => s.name === name)) {
      throw new Error('entry still saved');
    }
  } catch (e) {
    fail(e);
    player.sendMessage(`§c[delete] ${name}: ${String(e)}`);
    return;
  }
  stopRuns(name);
  // pending drafts of a deleted entry are dropped
  if (drafts.get(player.id)?.original === name) drafts.delete(player.id);
  saveDrafts(
    player,
    loadDrafts(player).filter((s) => s.data.original !== name),
  );
  player.sendMessage({ translate: 'menu.deleted', with: [name] });
}

// deleting asks for confirmation; cancel returns to the details
function confirmDelete(player: Player, c: Saved, from: From) {
  system.runTimeout(() => {
    const form = new CustomForm(player, { translate: 'menu.delete_one' });
    const back = () => showDetail(player, c, from);
    form
      .closeButton()
      .label({ translate: 'menu.delete_body', with: [c.name] })
      .button({ translate: 'menu.delete_one' }, () =>
        // runs on the next tick, outside the button callback
        open(form, () => {
          deleteEntry(player, c.name);
          if (from === 'events') showEvents(player);
          else if (from === 'areas') showAreas(player, categoryKey(c));
          else showList(player, categoryKey(c));
        }),
      )
      .button({ translate: 'menu.back' }, () => open(form, back));
    show(form, back);
  }, 5);
}

// ---------- create / edit command (multiple steps) ----------
interface Draft {
  name: string;
  category: string;
  chain: boolean;
  allowBlock: boolean;
  feedback: boolean;
  successMessage: string;
  errorMessage: string;
  item: string;
  itemMode: ItemMode;
  itemInterval: number;
  everyone: boolean;
  cooldown: number;
  steps: Step[];
  event?: EventConfig; // set when editing an event
  original?: string; // name before editing
  initial: string; // state when opened, to know if anything changed
  draftId?: string; // set once it is in the drafts list
}
const drafts = new Map<string, Draft>(); // open in the editor

// ---------- drafts list (saved on the player, survives restarts) ----------
const DRAFTS_KEY = 'bs:drafts';

type StoredDraft = { id: string } & (
  | { kind: 'command'; data: Draft }
  | { kind: 'teleport'; data: TeleportDraft }
);

const loadDrafts = (p: Player) => readList<StoredDraft>(p, DRAFTS_KEY);
const saveDrafts = (p: Player, list: StoredDraft[]) =>
  writeList(p, DRAFTS_KEY, list);

const removeDraft = (p: Player, id?: string) => {
  if (id)
    saveDrafts(
      p,
      loadDrafts(p).filter((s) => s.id !== id),
    );
};

// creates or updates the entry; the newest goes first
function storeDraft(
  p: Player,
  entry:
    | { kind: 'command'; data: Draft }
    | { kind: 'teleport'; data: TeleportDraft },
) {
  const id =
    entry.data.draftId ??
    `${Date.now()}-${Math.floor(Math.random() * 1000000)}`;
  entry.data.draftId = id;
  saveDrafts(p, [
    { id, ...entry },
    ...loadDrafts(p).filter((s) => s.id !== id),
  ]);
}

// moves the editor content to the drafts list
function keepCommandDraft(p: Player, d: Draft) {
  storeDraft(p, { kind: 'command', data: d });
  drafts.delete(p.id);
}

const draftKind = (s: StoredDraft): Kind => {
  if (s.kind === 'teleport') return 'teleport';
  return s.data.event ? 'event' : 'command';
};

const draftLabel = (s: StoredDraft): UIRawMessage => ({
  rawtext: [
    s.data.name.trim()
      ? { text: s.data.name.trim() }
      : { translate: 'menu.draft_unnamed' },
  ],
});

function openDraft(player: Player, s: StoredDraft) {
  // the entry being edited may have been removed or renamed meanwhile
  const exists = loadAll().some((c) => c.name === s.data.original);
  const original = exists ? s.data.original : undefined;
  if (s.kind === 'teleport') {
    showCreateTeleport(player, { ...s.data, original, draftId: s.id });
    return;
  }
  drafts.set(player.id, { ...s.data, original, draftId: s.id });
  showBuilder(player);
}

function showDrafts(player: Player, kind: Kind) {
  const list = loadDrafts(player).filter((s) => draftKind(s) === kind);
  const form = new CustomForm(player, { translate: 'menu.drafts' });
  form.closeButton().spacer();
  if (!list.length) form.label({ translate: 'menu.drafts_empty' });
  for (const s of list) {
    form
      .label(draftLabel(s))
      .button({ translate: 'menu.draft_continue' }, () =>
        open(form, () => openDraft(player, s)),
      )
      .button({ translate: 'menu.draft_delete' }, () => {
        removeDraft(player, s.id);
        open(form, () => showDrafts(player, kind));
      })
      .divider();
  }
  form
    .button({ translate: 'menu.back' }, () =>
      open(form, () => showHub(player, kind)),
    )
    .show()
    .catch(fail);
}

// an empty box (or only "/" and ";") does not count as a command
const isEmptyStep = (cmd: string) => splitCommands(cmd).length === 0;

const emptyStep = (): Step => ({
  cmd: '',
  delay: 0,
  timeout: 0,
  dependent: false,
});

// filled steps, without "/" and without empty boxes
const filledSteps = (d: Draft): Step[] =>
  d.steps
    // "a; b" in one box becomes two steps
    .flatMap((s) =>
      splitCommands(s.cmd).map((cmd, n) => ({
        ...s,
        cmd,
        delay: n === 0 ? s.delay : 0,
      })),
    )
    .map((s, i) => (i === 0 ? { ...s, dependent: false } : s));

const draftState = (d: Draft) =>
  JSON.stringify([
    d.name.trim(),
    d.category.trim(),
    d.chain,
    d.allowBlock,
    d.feedback,
    d.successMessage.trim(),
    d.errorMessage.trim(),
    d.item.trim(),
    d.itemMode,
    d.itemInterval,
    d.everyone,
    d.cooldown,
    filledSteps(d),
    d.event,
  ]);

// no argument: new command, already with one empty box
function newDraft(c?: Saved): Draft {
  const steps = c ? getSteps(c) : [];
  const d: Draft = {
    name: c?.name ?? '',
    category: c?.category ?? '',
    chain: c?.chain === true,
    allowBlock: c ? blockAllowed(c) : true,
    feedback: c?.feedback !== false,
    successMessage: c?.successMessage ?? '',
    errorMessage: c?.errorMessage ?? '',
    item: c?.item ?? '',
    itemMode: c ? itemMode(c) : 'once',
    itemInterval: c?.itemInterval ?? ITEM_INTERVAL,
    everyone: c?.everyone === true,
    cooldown: c?.cooldown ?? 0,
    event: c?.event ? { ...c.event } : undefined,
    steps: steps.length
      ? steps.map((s) => ({ ...s, cmd: escapeCommand(s.cmd) }))
      : [emptyStep()],
    original: c?.name,
    initial: '',
  };
  d.initial = draftState(d);
  return d;
}

function newEventDraft(): Draft {
  const d = newDraft();
  d.event = { type: 'blockBreak', enabled: true, chance: 100 };
  d.feedback = false; // a notice on every event would flood the chat
  d.initial = draftState(d);
  return d;
}

const getDraft = (p: Player): Draft => {
  let d = drafts.get(p.id);
  if (!d) {
    d = newDraft();
    drafts.set(p.id, d);
  }
  return d;
};

const nameTaken = (name: string, original?: string) => {
  const final = cleanName(name).toLowerCase();
  return loadAll().some(
    (c) => c.name.toLowerCase() === final && c.name !== original,
  );
};

const MAX_NAME = 32;

// undefined = valid name; original = entry being edited
function nameError(value: string, original?: string): UIRawMessage | undefined {
  const name = value.trim();
  if (!name) return { translate: 'menu.name_empty' };
  // the old name itself is still accepted
  if (name === original) return undefined;
  if (/\s/.test(name)) return { translate: 'menu.name_spaces' };
  if (!/^[\p{L}\p{N}_.-]+$/u.test(name)) {
    return { translate: 'menu.name_chars' };
  }
  if (name.length > MAX_NAME) return { translate: 'menu.name_long' };
  if (nameTaken(name, original)) {
    return { translate: 'menu.name_used', with: [name] };
  }
  return undefined;
}

// follows the name box: on-screen warning and button lock
function liveName(name: ObservableString, original?: string) {
  const status = new ObservableUIRawMessage({ translate: 'menu.name_ok' });
  const blocked = new ObservableBoolean(false);
  const check = (value: string) => {
    const error = nameError(value, original);
    status.setData(error ?? { translate: 'menu.name_ok' });
    blocked.setData(error !== undefined);
  };
  name.subscribe(check);
  check(name.getData());
  return { status, blocked };
}

interface Exit {
  name: string;
  original?: string; // old entry, when editing
  save: (name: string, original?: string) => boolean;
  after: () => void;
  discard: () => void;
  resume: (name: string) => void; // back to the editor
  keep: (name: string) => void; // stores it in the drafts list
  incomplete?: boolean; // has an empty step: only draft or discard
}

// asks on exit: nothing is overwritten without choosing "replace"
function askExit(player: Player, o: Exit) {
  system.runTimeout(() => {
    const name = new ObservableString(o.name, cw);
    const replace = liveName(name, o.original);
    const fresh = liveName(name);
    const locked = new ObservableBoolean(true);
    const form = new CustomForm(player, { translate: 'menu.confirm_title' });
    const back = () => o.resume(name.getData());
    const commit = (original?: string) => {
      const value = name.getData();
      open(form, () => {
        if (o.save(value, original)) o.after();
        else system.runTimeout(() => o.resume(value), 5);
      });
    };

    form
      .closeButton()
      .label({ translate: 'menu.confirm_body' })
      .textField({ translate: 'menu.field_name' }, name)
      .label(replace.status);
    if (o.incomplete) form.label({ translate: 'menu.steps_incomplete' });

    if (o.original) {
      form
        .button(
          { translate: 'menu.save_replace', with: [o.original] },
          () => commit(o.original),
          { disabled: o.incomplete ? locked : replace.blocked },
        )
        .label({ translate: 'menu.save_new_hint' });
    }

    form
      .button(
        { translate: o.original ? 'menu.save_new' : 'menu.save' },
        () => commit(),
        { disabled: o.incomplete ? locked : fresh.blocked },
      )
      .button({ translate: 'menu.save_draft' }, () => {
        const value = name.getData();
        open(form, () => {
          o.keep(value);
          player.sendMessage({ translate: 'menu.draft_kept' });
          o.after();
        });
      })
      .button({ translate: 'menu.discard' }, () => open(form, o.discard))
      .button({ translate: 'menu.keep_editing' }, () => open(form, back));
    show(form, () => {
      o.keep(name.getData());
      player.sendMessage({ translate: 'menu.draft_kept' });
    });
  }, 5);
}

function askExitDraft(player: Player, d: Draft, after: () => void) {
  askExit(player, {
    name: d.name,
    original: d.original,
    incomplete: d.steps.some((s) => isEmptyStep(s.cmd)),
    save: (name, original) => {
      const copying = !original && d.original !== undefined;
      const item = normalizeItem(d.item);
      // the item stays on the old one: an item runs only one command
      const dropItem = copying && findByItem(item)?.name === d.original;
      const ok = saveDraft(player, {
        ...d,
        name,
        original,
        item: dropItem ? '' : d.item,
      });
      if (!ok) drafts.set(player.id, d);
      else if (dropItem) {
        player.sendMessage({ translate: 'menu.item_not_copied' });
      }
      return ok;
    },
    after,
    discard: () => {
      drafts.delete(player.id);
      removeDraft(player, d.draftId);
      after();
    },
    resume: (name) => {
      d.name = name;
      drafts.set(player.id, d);
      showBuilder(player);
    },
    keep: (name) => {
      d.name = name;
      keepCommandDraft(player, d);
    },
  });
}

// false if name or step is missing (the draft is kept)
function saveDraft(player: Player, d: Draft): boolean {
  const finalName = cleanName(d.name);
  const steps = filledSteps(d);
  const error = nameError(d.name, d.original);
  if (error) {
    player.sendMessage(error);
    return false;
  }
  const empty = d.steps.findIndex((s) => isEmptyStep(s.cmd));
  if (empty >= 0) {
    player.sendMessage({
      translate: 'menu.step_empty',
      with: [String(empty + 1)],
    });
    return false;
  }
  if (!steps.length) {
    player.sendMessage({ translate: 'menu.need_step' });
    return false;
  }
  const item = d.event ? '' : normalizeItem(d.item);
  if (item) {
    if (!itemExists(item)) {
      player.sendMessage({ translate: 'menu.item_invalid', with: [item] });
      return false;
    }
    const owner = findByItem(item);
    const own = [d.original, finalName].map((n) => n?.toLowerCase());
    if (owner && !own.includes(owner.name.toLowerCase())) {
      player.sendMessage({ translate: 'menu.item_used', with: [owner.name] });
      return false;
    }
  }
  if (d.original) saveAll(loadAll().filter((c) => c.name !== d.original));
  // the old loops would keep running the previous steps
  if (d.original) stopRuns(d.original);
  upsert({
    name: finalName,
    kind: d.event ? 'event' : 'command',
    event: d.event,
    steps,
    chain: d.chain,
    allowBlock: d.allowBlock,
    category: d.category.trim() || undefined,
    feedback: d.feedback,
    successMessage: d.successMessage.trim() || undefined,
    errorMessage: d.errorMessage.trim() || undefined,
    item: item || undefined,
    itemMode: d.itemMode,
    itemInterval: d.itemInterval,
    everyone: d.everyone,
    cooldown: d.cooldown || undefined,
  });
  drafts.delete(player.id);
  removeDraft(player, d.draftId);
  player.sendMessage({ translate: 'menu.saved', with: [finalName] });
  return true;
}

// player closed the editor
function closeDraft(player: Player) {
  const d = getDraft(player);
  if (draftState(d) === d.initial) {
    drafts.delete(player.id);
    removeDraft(player, d.draftId); // nothing left to keep
    return;
  }
  askExitDraft(player, d, () => {});
}

function showBuilder(player: Player) {
  const d = getDraft(player);
  const name = new ObservableString(d.name, cw);
  const category = new ObservableString(d.category, cw);
  const chain = new ObservableBoolean(d.chain, cw);
  const allow = new ObservableBoolean(d.allowBlock, cw);
  const feedback = new ObservableBoolean(d.feedback, cw);
  const successMessage = new ObservableString(d.successMessage, cw);
  const errorMessage = new ObservableString(d.errorMessage, cw);
  const item = new ObservableString(d.item, cw);
  const mode = new ObservableNumber(ITEM_MODES.indexOf(d.itemMode), cw);
  const itemInterval = new ObservableNumber(d.itemInterval, cw);
  const everyone = new ObservableBoolean(d.everyone, cw);
  const cooldown = new ObservableNumber(d.cooldown, cw);
  const boxes = d.steps.map((s) => new ObservableString(s.cmd, cw));

  // event fields (unused for plain commands)
  const ev = d.event;
  const dimensions = ['', ...listDimensions(player.dimension.id)];
  if (ev?.dim && !dimensions.includes(ev.dim)) dimensions.push(ev.dim);
  const sneakOptions = ['', 'yes', 'no'] as const;
  const type = new ObservableNumber(
    Math.max(0, EVENT_TYPES.indexOf(ev?.type ?? 'blockBreak')),
    cw,
  );
  const enabled = new ObservableBoolean(ev?.enabled !== false, cw);
  const target = new ObservableString(ev?.target ?? '', cw);
  const held = new ObservableString(ev?.held ?? '', cw);
  const tag = new ObservableString(ev?.tag ?? '', cw);
  const evDim = new ObservableNumber(
    Math.max(0, dimensions.indexOf(ev?.dim ?? '')),
    cw,
  );
  const sneaking = new ObservableNumber(
    Math.max(0, sneakOptions.indexOf(ev?.sneaking ?? '')),
    cw,
  );
  const chance = new ObservableNumber(ev?.chance ?? 100, cw);

  // adds the block in the player's crosshair to the target filter
  const addLookedBlock = (prefix: '' | '!') => {
    const block = player.getBlockFromViewDirection({
      maxDistance: 16,
      includePassableBlocks: true, // plants, torches etc.
    })?.block;
    if (!block) {
      player.sendMessage({ translate: 'menu.look_none' });
      return;
    }
    const id = prefix + block.typeId.replace(/^minecraft:/, '');
    const entries = target
      .getData()
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean);
    if (!entries.includes(id)) target.setData([...entries, id].join(', '));
  };

  // stores the fields in the draft before leaving this screen
  const sync = () => {
    if (ev) {
      ev.type = EVENT_TYPES[type.getData()] ?? 'blockBreak';
      ev.enabled = enabled.getData();
      ev.target = target.getData().trim() || undefined;
      ev.held = held.getData().trim() || undefined;
      ev.tag = tag.getData().trim() || undefined;
      ev.dim = dimensions[evDim.getData()] || undefined;
      ev.sneaking = sneakOptions[sneaking.getData()] || undefined;
      ev.chance = chance.getData();
    }
    d.name = name.getData();
    d.category = category.getData();
    d.chain = chain.getData();
    d.allowBlock = allow.getData();
    d.feedback = feedback.getData();
    d.successMessage = successMessage.getData();
    d.errorMessage = errorMessage.getData();
    d.item = item.getData();
    d.itemMode = ITEM_MODES[mode.getData()] ?? 'once';
    d.itemInterval = itemInterval.getData();
    d.everyone = everyone.getData();
    d.cooldown = cooldown.getData();
    boxes.forEach((box, i) => (d.steps[i].cmd = box.getData()));
  };

  const check = liveName(name, d.original);
  // save stays locked while the name is invalid or a step is empty
  const blocked = new ObservableBoolean(false);
  const empties = boxes.map(() => new ObservableBoolean(false));
  const refresh = () => {
    boxes.forEach((box, i) => empties[i].setData(isEmptyStep(box.getData())));
    blocked.setData(
      check.blocked.getData() || empties.some((e) => e.getData()),
    );
  };
  boxes.forEach((box) => box.subscribe(refresh));
  name.subscribe(refresh); // runs after liveName's own listener
  refresh();

  const form = new CustomForm(player, {
    translate: ev ? 'menu.create_event' : 'menu.create_command',
  });
  form
    .closeButton()
    .spacer()
    .textField({ translate: 'menu.field_name' }, name)
    .label(check.status);

  if (ev) {
    form
      .dropdown(
        { translate: 'menu.event_type' },
        type,
        EVENT_TYPES.map((t, value) => ({ label: eventText(t), value })),
      )
      .toggle({ translate: 'menu.event_enabled' }, enabled)
      .textField({ translate: 'menu.event_target' }, target, {
        description: { translate: 'menu.event_target_desc' },
      })
      .button({ translate: 'menu.look_add' }, () => addLookedBlock(''))
      .button({ translate: 'menu.look_exclude' }, () => addLookedBlock('!'))
      .textField({ translate: 'menu.event_held' }, held, {
        description: { translate: 'menu.event_held_desc' },
      })
      .textField({ translate: 'menu.event_tag' }, tag, {
        description: { translate: 'menu.event_tag_desc' },
      })
      .dropdown(
        { translate: 'menu.field_dimension' },
        evDim,
        dimensions.map((id, value) => ({
          label: id ? dimName(id) : { translate: 'menu.any' },
          value,
        })),
      )
      .dropdown(
        { translate: 'menu.event_sneaking' },
        sneaking,
        sneakOptions.map((o, value) => ({
          label: { translate: o ? `menu.${o}` : 'menu.any' },
          value,
        })),
      )
      .slider({ translate: 'menu.event_chance' }, chance, 1, 100, { step: 1 });
  } else {
    form
      .textField({ translate: 'menu.field_category' }, category, {
        description: { translate: 'menu.field_category_desc' },
      })
      .toggle({ translate: 'menu.allow_players' }, everyone, {
        description: { translate: 'menu.allow_players_desc' },
      })
      .toggle({ translate: 'menu.allow_block' }, allow, {
        description: { translate: 'menu.allow_block_desc' },
      })
      .textField({ translate: 'menu.item' }, item, {
        description: { translate: 'menu.item_desc' },
      })
      .button({ translate: 'menu.item_from_hand' }, () => {
        const held = player
          .getComponent('minecraft:inventory')
          ?.container.getItem(player.selectedSlotIndex);
        if (held) item.setData(held.typeId);
        else player.sendMessage({ translate: 'menu.item_empty_hand' });
      })
      .dropdown(
        { translate: 'menu.item_mode' },
        mode,
        ITEM_MODES.map((m, value) => ({
          label: { translate: `menu.item_mode_${m}` },
          value,
        })),
        { description: { translate: 'menu.item_mode_desc' } },
      )
      .slider({ translate: 'menu.item_interval' }, itemInterval, 1, 100, {
        step: 1,
      });
  }

  form
    .toggle({ translate: 'menu.field_chain' }, chain, {
      description: { translate: 'menu.field_chain_desc' },
    })
    .toggle({ translate: 'menu.feedback' }, feedback, {
      description: { translate: 'menu.feedback_desc' },
    })
    .textField({ translate: 'menu.success_message' }, successMessage, {
      description: { translate: 'menu.success_message_desc' },
    })
    .textField({ translate: 'menu.error_message' }, errorMessage, {
      description: { translate: 'menu.error_message_desc' },
    })
    .slider({ translate: 'menu.cooldown_field' }, cooldown, 0, 300, {
      step: 1,
    })
    .divider()
    .header({ translate: 'menu.steps_header' })
    .label({ translate: 'menu.variables' });
  if (ev) form.label({ translate: 'menu.event_variables' });

  // one text box per step
  d.steps.forEach((s, i) => {
    const tags = stepTags(s).join(' · ');

    form.textField(
      { translate: 'menu.step_box', with: [String(i + 1)] },
      boxes[i],
      tags ? { description: `§7${tags}` } : {},
    );
    form.label(
      { translate: 'menu.step_empty', with: [String(i + 1)] },
      { visible: empties[i] },
    );
    form.button(
      { translate: 'menu.step_options', with: [String(i + 1)] },
      () => {
        sync();
        open(form, () => showStepOptions(player, i));
      },
    );
  });

  form
    .spacer()
    .button({ translate: 'menu.add_step' }, () => {
      sync();
      d.steps.push(emptyStep());
      open(form, () => showBuilder(player));
    })
    .divider()

    // ---- actions ----
    .button(
      { translate: 'menu.save' },
      () => {
        sync();
        open(form, () => {
          if (saveDraft(player, d)) leaveEditor(player, d);
          else system.runTimeout(() => showBuilder(player), 5);
        });
      },
      { disabled: blocked },
    )
    .button({ translate: 'menu.save_draft' }, () => {
      sync();
      open(form, () => {
        keepCommandDraft(player, d);
        player.sendMessage({ translate: 'menu.draft_kept' });
        leaveEditor(player, d);
      });
    })
    .button({ translate: 'menu.back' }, () => {
      sync();
      form.close();
      system.run(() => {
        if (draftState(d) === d.initial) {
          drafts.delete(player.id);
          removeDraft(player, d.draftId);
          leaveEditor(player, d);
          return;
        }
        askExitDraft(player, d, () => leaveEditor(player, d));
      });
    });

  show(form, () => {
    sync();
    closeDraft(player);
  });
}

// menu to return to after leaving the editor
const leaveEditor = (player: Player, d: Draft) =>
  showHub(player, d.event ? 'event' : 'command');

// delay, timeout, dependency and order of a step
function showStepOptions(player: Player, index: number) {
  const d = getDraft(player);
  const cur = d.steps[index];

  const delay = new ObservableNumber(cur.delay, cw);
  const timeout = new ObservableNumber(cur.timeout ?? 0, cw);
  const dependent = new ObservableBoolean(cur.dependent ?? false, cw);
  const repeat = new ObservableString(String(cur.repeat ?? 1), cw);
  const repeatStatus = new ObservableUIRawMessage({
    translate: 'menu.number_ok',
  });
  const invalid = new ObservableBoolean(false);
  const checkRepeat = (value: string) => {
    const error = repeatError(value);
    repeatStatus.setData(error ?? { translate: 'menu.number_ok' });
    invalid.setData(error !== undefined);
  };
  repeat.subscribe(checkRepeat);
  checkRepeat(repeat.getData());
  const interval = new ObservableNumber(cur.interval ?? 0, cw);
  const infinite = new ObservableBoolean(cur.infinite === true, cw);

  const sync = () => {
    cur.delay = delay.getData();
    cur.timeout = timeout.getData();
    cur.dependent = index > 0 && dependent.getData();
    // an invalid number keeps the last valid one
    if (!repeatError(repeat.getData())) cur.repeat = Number(repeat.getData());
    cur.interval = interval.getData();
    cur.infinite = infinite.getData();
  };

  const form = new CustomForm(player, {
    translate: 'menu.step_title',
    with: [String(index + 1)],
  });
  const toBuilder = () => open(form, () => showBuilder(player));
  const move = (to: number) => {
    sync();
    [d.steps[index], d.steps[to]] = [d.steps[to], d.steps[index]];
    d.steps[0].dependent = false; // the first step doesn't depend on any other
    toBuilder();
  };

  form
    .closeButton()
    .spacer()
    .label(`/${cur.cmd.replace(/^\//, '')}`)
    .divider()
    .slider({ translate: 'menu.step_delay' }, delay, 0, 60, {
      step: 0.5,
      description: { translate: 'menu.step_delay_desc' },
    })
    .slider({ translate: 'menu.step_timeout' }, timeout, 0, 60, {
      step: 0.5,
      description: { translate: 'menu.step_timeout_desc' },
    })
    .textField({ translate: 'menu.step_repeat' }, repeat)
    .label(repeatStatus)
    .toggle({ translate: 'menu.step_infinite' }, infinite, {
      description: { translate: 'menu.step_infinite_desc' },
    })
    .slider({ translate: 'menu.step_interval' }, interval, 0, 60, {
      step: 0.5,
    });

  if (index > 0) {
    form.toggle({ translate: 'menu.step_dependent' }, dependent, {
      description: { translate: 'menu.step_dependent_desc' },
    });
  }

  form
    .divider()
    .button(
      { translate: 'menu.step_test' },
      () => {
        sync();
        const cmds = splitCommands(cur.cmd);
        if (!cmds.length) return;
        form.close();
        // runs once, without saving, and returns to this screen
        system.run(() => {
          execute(
            {
              name: d.name || 'test',
              kind: 'command',
              chain: true,
              steps: cmds.map((cmd) => ({ cmd, delay: 0 })),
            },
            [player],
            player.dimension,
            player.id,
          );
          system.runTimeout(() => showStepOptions(player, index), 40);
        });
      },
      { disabled: invalid },
    )
    .button(
      { translate: 'menu.step_duplicate' },
      () => {
        sync();
        d.steps.splice(index + 1, 0, { ...cur });
        toBuilder();
      },
      { disabled: invalid },
    );
  if (index > 0) {
    form.button({ translate: 'menu.move_up' }, () => move(index - 1), {
      disabled: invalid,
    });
  }
  if (index < d.steps.length - 1) {
    form.button({ translate: 'menu.move_down' }, () => move(index + 1), {
      disabled: invalid,
    });
  }
  if (d.steps.length > 1) {
    form.button({ translate: 'menu.remove_step' }, () => {
      d.steps.splice(index, 1);
      d.steps[0].dependent = false;
      toBuilder();
    });
  }
  form.button(
    { translate: 'menu.back' },
    () => {
      sync();
      toBuilder();
    },
    { disabled: invalid },
  );

  show(form, () => {
    sync();
    closeDraft(player);
  });
}

// ---------- create teleport ----------
interface TeleportDraft {
  name: string;
  category: string;
  location: string;
  dim: string; // id, e.g. "nether" or "addon:dimension"
  allowBlock: boolean;
  feedback: boolean;
  everyone: boolean;
  cooldown: number;
  original?: string; // name before editing
  draftId?: string;
}

const teleportDraft = (c: Saved): TeleportDraft => ({
  name: c.name,
  category: c.category ?? '',
  location: c.pos ? `${c.pos.x} ${c.pos.y} ${c.pos.z}` : '',
  dim: c.dim ?? 'overworld',
  allowBlock: blockAllowed(c),
  feedback: c.feedback !== false,
  everyone: c.everyone === true,
  cooldown: c.cooldown ?? 0,
  original: c.name,
});

// draft: values to reopen the screen without losing what was typed
function showCreateTeleport(player: Player, draft?: TeleportDraft) {
  const { x, y, z } = player.location;
  // field prefilled with the player's current position
  const start: TeleportDraft = {
    name: '',
    category: '',
    location: `${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)}`,
    dim: shortDim(player.dimension.id),
    allowBlock: true,
    feedback: true,
    everyone: false,
    cooldown: 0,
  };
  const init = draft ?? start;
  const name = new ObservableString(init.name, cw);
  const category = new ObservableString(init.category, cw);
  const location = new ObservableString(init.location, cw);
  const dimensions = listDimensions(player.dimension.id);
  // keeps the saved dimension even if its add-on isn't loaded
  if (!dimensions.includes(init.dim)) dimensions.push(init.dim);
  const dim = new ObservableNumber(
    Math.max(0, dimensions.indexOf(init.dim)),
    cw,
  );
  const allowBlock = new ObservableBoolean(init.allowBlock, cw);
  const feedback = new ObservableBoolean(init.feedback, cw);
  const everyone = new ObservableBoolean(init.everyone, cw);
  const cooldown = new ObservableNumber(init.cooldown, cw);
  const form = new CustomForm(player, {
    translate: init.original ? 'menu.edit' : 'menu.create_teleport',
  });
  const leave = () =>
    init.original
      ? showAreas(player, init.category.trim())
      : showHub(player, 'teleport');

  const read = (): TeleportDraft => ({
    name: name.getData(),
    category: category.getData(),
    location: location.getData(),
    dim: dimensions[dim.getData()] ?? 'overworld',
    allowBlock: allowBlock.getData(),
    feedback: feedback.getData(),
    everyone: everyone.getData(),
    cooldown: cooldown.getData(),
    original: init.original,
    draftId: init.draftId,
  });

  const save = (v: TeleportDraft): boolean => {
    const finalName = cleanName(v.name);
    const pos = parsePos(v.location);
    const error = nameError(v.name, v.original);
    if (error || !pos) {
      player.sendMessage(error ?? { translate: 'menu.invalid' });
      return false;
    }
    if (v.original) saveAll(loadAll().filter((c) => c.name !== v.original));
    upsert({
      name: finalName,
      kind: 'teleport',
      pos,
      dim: v.dim,
      allowBlock: v.allowBlock,
      feedback: v.feedback,
      everyone: v.everyone,
      cooldown: v.cooldown || undefined,
      category: v.category.trim() || undefined,
    });
    removeDraft(player, v.draftId);
    player.sendMessage({ translate: 'menu.saved', with: [finalName] });
    return true;
  };

  // new: asks if a name/category was typed; editing: if anything changed
  const saved = loadAll().find((c) => c.name === init.original);
  const worthAsking = (v: TeleportDraft) =>
    saved
      ? JSON.stringify({ ...v, draftId: undefined }) !==
        JSON.stringify(teleportDraft(saved))
      : v.name.trim() !== '' || v.category.trim() !== '';

  const confirm = (v: TeleportDraft, after: () => void) =>
    askExit(player, {
      name: v.name,
      original: v.original,
      save: (newName, original) => save({ ...v, name: newName, original }),
      after,
      discard: () => {
        removeDraft(player, v.draftId);
        after();
      },
      resume: (newName) => showCreateTeleport(player, { ...v, name: newName }),
      keep: (newName) =>
        storeDraft(player, {
          kind: 'teleport',
          data: { ...v, name: newName },
        }),
    });

  const check = liveName(name, init.original);

  form
    .closeButton()
    .textField({ translate: 'menu.field_name' }, name)
    .label(check.status)
    .textField({ translate: 'menu.field_category' }, category, {
      description: { translate: 'menu.field_category_desc' },
    })
    .textField({ translate: 'menu.field_location' }, location, {
      description: { translate: 'menu.field_location_desc' },
    })
    .dropdown(
      { translate: 'menu.field_dimension' },
      dim,
      dimensions.map((id, value) => ({ label: dimName(id), value })),
    )
    .toggle({ translate: 'menu.allow_players' }, everyone, {
      description: { translate: 'menu.allow_players_desc' },
    })
    .toggle({ translate: 'menu.allow_block' }, allowBlock, {
      description: { translate: 'menu.allow_block_desc' },
    })
    .toggle({ translate: 'menu.feedback' }, feedback)
    .slider({ translate: 'menu.cooldown_field' }, cooldown, 0, 300, {
      step: 1,
    })
    .spacer()
    .button(
      { translate: 'menu.save' },
      () => {
        const v = read();
        open(form, () => {
          if (save(v)) {
            leave();
          } else system.runTimeout(() => showCreateTeleport(player, v), 5);
        });
      },
      { disabled: check.blocked },
    )
    .button({ translate: 'menu.save_draft' }, () => {
      const v = read();
      open(form, () => {
        storeDraft(player, { kind: 'teleport', data: v });
        player.sendMessage({ translate: 'menu.draft_kept' });
        showHub(player, 'teleport');
      });
    })
    .button({ translate: 'menu.back' }, () => {
      const v = read();
      open(form, () => {
        if (worthAsking(v)) confirm(v, leave);
        else leave();
      });
    });

  show(form, () => {
    const v = read();
    if (worthAsking(v)) confirm(v, () => {});
  });
}

// ---------- chat / command block commands ----------
system.beforeEvents.startup.subscribe(({ customCommandRegistry }) => {
  customCommandRegistry.registerCommand(
    {
      name: 'bs:menu',
      description: 'Open the menu',
      permissionLevel: CommandPermissionLevel.Any,
      cheatsRequired: true,
    },
    (origin) => {
      const player = origin.sourceEntity;
      if (!(player instanceof Player)) {
        return {
          status: CustomCommandStatus.Failure,
          message: 'Players only.',
        };
      }
      // delay so the chat closes before the form opens
      system.runTimeout(() => showMain(player), 10);
      return { status: CustomCommandStatus.Success };
    },
  );

  // /bs:stop [name] — a regular player only stops what they started
  customCommandRegistry.registerCommand(
    {
      name: 'bs:stop',
      description: 'Stop running commands',
      permissionLevel: CommandPermissionLevel.Any,
      cheatsRequired: true,
      optionalParameters: [
        { name: 'name', type: CustomCommandParamType.String },
      ],
    },
    (origin, name?: string) => {
      const caller = origin.sourceEntity ?? origin.initiator;
      const owner =
        caller instanceof Player && !isAdmin(caller) ? caller.id : undefined;
      const count = stopRuns(name, owner);
      return {
        status: CustomCommandStatus.Success,
        message: `Stopped: ${count}`,
      };
    },
  );

  // /bs:run <name> [target]  — works in chat and command blocks
  customCommandRegistry.registerCommand(
    {
      name: 'bs:run',
      description: 'Run a saved command or teleport',
      permissionLevel: CommandPermissionLevel.Any,
      cheatsRequired: true,
      mandatoryParameters: [
        { name: 'name', type: CustomCommandParamType.String },
      ],
      optionalParameters: [
        { name: 'target', type: CustomCommandParamType.PlayerSelector },
      ],
    },
    (origin, name: string, target?: Player[]) => {
      const found = loadAll().find(
        (c) => c.name.toLowerCase() === name.toLowerCase(),
      );
      if (!found) {
        return { status: CustomCommandStatus.Failure, message: 'Not found.' };
      }

      // NPC: the initiator is the player who clicked, so their permission applies
      const caller = origin.initiator ?? origin.sourceEntity;
      const isPlayer = caller instanceof Player;

      if (isPlayer && !canUse(caller as Player, found)) {
        return {
          status: CustomCommandStatus.Failure,
          message: 'No permission.',
        };
      }

      // mobs and NPCs without a player: only what is allowed for everyone
      if (!isPlayer && caller && !found.everyone) {
        return {
          status: CustomCommandStatus.Failure,
          message: 'Only operators and command blocks.',
        };
      }

      // without a player (command block, console): only if the entry allows it
      if (!isPlayer && !blockAllowed(found)) {
        return {
          status: CustomCommandStatus.Failure,
          message: 'This command is not allowed from command blocks.',
        };
      }

      const targets: Player[] = target?.length
        ? target
        : isPlayer
          ? [caller as Player]
          : [];

      if (found.kind === 'teleport' && !targets.length) {
        return {
          status: CustomCommandStatus.Failure,
          message: 'Specify a target, e.g. /bs:run ' + found.name + ' @p',
        };
      }

      const dim: Dimension =
        origin.sourceBlock?.dimension ??
        origin.sourceEntity?.dimension ??
        world.getDimension('overworld');

      const player = isPlayer ? (caller as Player) : undefined;
      system.run(() => trigger(found, player, targets, dim));
      return { status: CustomCommandStatus.Success };
    },
  );
});

// ---------- example commands ----------
const EXAMPLES_KEY = 'bs:examples_loaded_en';

// imported only once per world, so deleted examples don't come back
world.afterEvents.worldLoad.subscribe(() => {
  if (world.getDynamicProperty(EXAMPLES_KEY)) return;
  const list = loadAll();
  const names = new Set(list.map((c) => c.name.toLowerCase()));
  const added = (examples as Saved[]).filter(
    (c) => !names.has(c.name.toLowerCase()),
  );
  saveAll([...list, ...added]);
  world.setDynamicProperty(EXAMPLES_KEY, true);
});

// ---------- linked item ----------
const lastUse = new Map<string, number>(); // player -> tick of the last use
const lastFire = new Map<string, number>(); // hold mode: last execution
const holding = new Map<string, number>(); // player -> interval id

const linked = (player: Player, itemId: string) => {
  const found = findByItem(itemId);
  // no permission: the item works normally, with no chat warning
  return found && canUse(player, found) ? found : undefined;
};

// hold mode: at most one execution per interval
const fireHeld = (found: Saved, player: Player) => {
  const now = system.currentTick;
  const gap = found.itemInterval ?? ITEM_INTERVAL;
  if (now - (lastFire.get(player.id) ?? -gap) < gap) return;
  lastFire.set(player.id, now);
  trigger(found, player, [player], player.dimension, true);
};

const release = (playerId: string) => {
  const id = holding.get(playerId);
  if (id !== undefined) system.clearRun(id);
  holding.delete(playerId);
};

world.afterEvents.itemUse.subscribe(({ source, itemStack }) => {
  const found = linked(source, itemStack.typeId);
  if (!found) return;
  const mode = itemMode(found);
  if (mode === 'hold') return fireHeld(found, source);
  // once/toggle: repeats of a held button count as a single use
  const now = system.currentTick;
  const last = lastUse.get(source.id) ?? -10;
  lastUse.set(source.id, now);
  if (now - last < 10) return;
  if (mode === 'toggle') toggleLoop(found, source);
  else trigger(found, source, [source], source.dimension);
});

// only items with a use duration (food, bow, custom use_modifiers) get these
world.afterEvents.itemStartUse.subscribe(({ source, itemStack }) => {
  const found = linked(source, itemStack.typeId);
  if (!found || itemMode(found) !== 'hold') return;
  release(source.id);
  const id = system.runInterval(() => {
    const held = source.isValid
      ? source
          .getComponent('minecraft:inventory')
          ?.container.getItem(source.selectedSlotIndex)?.typeId
      : undefined;
    if (held !== found.item) release(source.id);
    else fireHeld(found, source);
  }, found.itemInterval ?? ITEM_INTERVAL);
  holding.set(source.id, id);
});
world.afterEvents.itemStopUse.subscribe(({ source }) => release(source.id));