import {
  system,
  world,
  Player,
  Dimension,
  ItemTypes,
  DimensionTypes,
  RawMessage,
  PlayerPermissionLevel,
} from '@minecraft/server';

// ---------- data ----------
const STORE_KEY = 'bs:custom_commands';

export interface Step {
  cmd: string; // without "/"
  delay: number; // seconds to wait before running
  dependent?: boolean; // only runs if the previous step succeeded
  timeout?: number; // seconds to keep trying until it works (0 = single attempt)
  repeat?: number; // how many times it runs (default 1)
  interval?: number; // seconds between repetitions
  infinite?: boolean; // repeats until stopped (ignores repeat)
}

export const EVENT_TYPES = [
  'blockBreak',
  'blockPlace',
  'blockInteract',
  'blockAbove', // a block is placed on top of the target block
  'entityKill',
  'entityHit',
  'playerDie',
  'itemUse',
  'join',
  'respawn',
  'dimensionChange',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface EventConfig {
  type: EventType;
  enabled: boolean;
  target?: string; // block/entity/item ids, comma separated (empty = any)
  held?: string; // item in the main hand (empty = any)
  tag?: string; // player tag (empty = any)
  dim?: string; // e.g. "nether" (empty = any)
  sneaking?: 'yes' | 'no'; // undefined = either
  chance?: number; // 1-100 (%)
}

export const ITEM_MODES = ['once', 'hold', 'toggle'] as const;
export type ItemMode = (typeof ITEM_MODES)[number];
export const ITEM_INTERVAL = 10;

export interface Saved {
  name: string;
  kind: 'command' | 'teleport' | 'event';
  event?: EventConfig; // events only
  steps?: Step[]; // commands and events
  command?: string; // old format: "a; b; c" (migrated in getSteps)
  chain?: boolean; // on: sequential / off: all start together
  pos?: { x: number; y: number; z: number };
  dim?: string;
  allowBlock?: boolean; // default: allowed (only false blocks)
  category?: string; // organization only (commands and teleports)
  feedback?: boolean; // chat messages on run, errors included (only false disables them)
  successMessage?: string; // empty = default notice; {player} = player name
  errorMessage?: string; // text sent when something fails
  item?: string; // item that runs the command when used
  itemMode?: ItemMode; // how the linked item behaves (default: once)
  itemInterval?: number; // ticks between repetitions (hold and toggle)
  itemRepeat?: boolean; // old format, same as itemMode "hold"
  everyone?: boolean; // regular players can use it too (default: operators only)
  cooldown?: number; // seconds between uses, per player
}

export const itemMode = (c: Saved): ItemMode =>
  c.itemMode ?? (c.itemRepeat ? 'hold' : 'once');

export const isAdmin = (p: Player) =>
  p.playerPermissionLevel === PlayerPermissionLevel.Operator;

// per command/teleport: operators always; players only if allowed
export const canUse = (p: Player, c: Saved) =>
  isAdmin(p) || c.everyone === true;

export const blockAllowed = (c: Saved) => c.allowBlock !== false;

// normalizes steps (including old formats)
export const getSteps = (c: Saved): Step[] => {
  const raw: Step[] =
    c.steps ??
    (c.command ?? '')
      .split(';')
      .map((s) => s.trim().replace(/^\//, ''))
      .filter(Boolean)
      .map((cmd) => ({ cmd, delay: 0 }));

  return raw.map((s, i) => ({
    cmd: s.cmd,
    delay: s.delay ?? 0,
    timeout: s.timeout ?? 0,
    repeat: s.repeat ?? 1,
    interval: s.interval ?? 0,
    infinite: s.infinite === true,
    // old chains stopped on failure: same as every step being dependent
    dependent: s.dependent ?? (c.chain === true && i > 0),
  }));
};

// the list is split into parts: each dynamic property has a size limit
const CHUNK = 8000;

// works for the world and for a player (both have dynamic properties)
type Store = Pick<Player, 'getDynamicProperty' | 'setDynamicProperty'>;

export const readList = <T>(store: Store, key: string): T[] => {
  try {
    let text = '';
    for (let i = 0; ; i++) {
      const part = store.getDynamicProperty(i ? `${key}:${i}` : key);
      if (typeof part !== 'string') break;
      text += part;
    }
    return JSON.parse(text || '[]');
  } catch (e) {
    console.error('[bs:store]', e);
    return [];
  }
};

export const writeList = (store: Store, key: string, list: unknown[]) => {
  const partKey = (i: number) => (i ? `${key}:${i}` : key);
  const text = JSON.stringify(list);
  const total = Math.ceil(text.length / CHUNK);
  for (let i = 0; i < total; i++) {
    store.setDynamicProperty(
      partKey(i),
      text.slice(i * CHUNK, (i + 1) * CHUNK),
    );
  }
  // removes leftovers from when the list was larger
  for (let i = total; store.getDynamicProperty(partKey(i)) !== undefined; i++) {
    store.setDynamicProperty(partKey(i), undefined);
  }
};

export const loadAll = (): Saved[] => readList<Saved>(world, STORE_KEY);
// events are read on every block break, hit etc., so they are cached
let events: Saved[] | undefined;
export const loadEvents = () =>
  (events ??= loadAll().filter((c) => c.kind === 'event'));
export const saveAll = (list: Saved[]) => {
  events = undefined;
  writeList(world, STORE_KEY, list);
};

// short labels shown next to each step
export const stepTags = (s: Step) =>
  [
    s.delay ? `+${s.delay}s` : '',
    s.dependent ? 'dep' : '',
    s.timeout ? `wait ${s.timeout}s` : '',
    s.infinite ? '∞' : (s.repeat ?? 1) > 1 ? `x${s.repeat}` : '',
  ].filter(Boolean);

export const hasInfinite = (c: Saved) => getSteps(c).some((s) => s.infinite);

export const upsert = (entry: Saved) => {
  const list = loadAll().filter(
    (c) => c.name.toLowerCase() !== entry.name.toLowerCase(),
  );
  list.push(entry);
  saveAll(list);
};

// ---------- repetitions ----------
export const MAX_REPEAT = 10000;

// digits only: "E20", "1e3", "2.5" and "-1" are rejected
export const repeatError = (text: string): RawMessage | undefined => {
  const value = text.trim();
  if (!value) return { translate: 'menu.number_empty' };
  if (!/^\d+$/.test(value)) {
    return { translate: 'menu.number_invalid', with: [value] };
  }
  const n = Number(value);
  if (n < 1 || n > MAX_REPEAT) {
    return { translate: 'menu.number_range', with: [String(MAX_REPEAT)] };
  }
  return undefined;
};

// names without spaces, so they work as a command argument
export const cleanName = (s: string) => s.trim().replace(/\s+/g, '_');

// ---------- dimensions (vanilla + registered by any add-on) ----------
export const shortDim = (id: string) => id.replace(/^minecraft:/, '');

const VANILLA: Record<string, string> = {
  overworld: 'Overworld',
  nether: 'Nether',
  the_end: 'The End',
};
export const dimName = (id: string) => VANILLA[shortDim(id)] ?? id;

// vanilla first; extra ensures the dimension the player is in
export const listDimensions = (extra?: string): string[] => {
  const ids = new Set(Object.keys(VANILLA));
  try {
    for (const t of DimensionTypes.getAll()) ids.add(shortDim(t.typeId));
  } catch (e) {
    console.warn('[bs:dim]', e);
  }
  if (extra) ids.add(shortDim(extra));
  return [...ids];
};

// undefined if the add-on that owns the dimension was removed
export const findDimension = (id: string): Dimension | undefined => {
  try {
    return world.getDimension(id);
  } catch {
    return undefined;
  }
};

export const coords = (c: Saved) =>
  c.pos ? `${c.pos.x} ${c.pos.y} ${c.pos.z} (${c.dim ?? 'overworld'})` : '';

const stepText = (s: Step) => {
  const tags = stepTags(s).join(', ');
  return `/${s.cmd}${tags ? ` (${tags})` : ''}`;
};

export const describe = (c: Saved) =>
  c.kind === 'teleport'
    ? `Teleport: ${coords(c)}`
    : getSteps(c)
        .map((s, i) => `§l${i + 1}.§r ${stepText(s)}`)
        .join('\n');

export const usage = (c: Saved) =>
  c.kind === 'teleport' ? `/bs:run ${c.name} @p` : `/bs:run ${c.name}`;

export const parsePos = (text: string) => {
  const n = text
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (n.length !== 3 || n.some((v) => !Number.isFinite(v))) return undefined;
  return { x: n[0], y: n[1], z: n[2] };
};

// ---------- text boxes and items ----------
// splits "a; b" into two commands, ignoring ";" inside quotes, [] or {}
// use "\;" to write a literal ";" (e.g. in /say)
export const splitCommands = (text: string): string[] => {
  const out: string[] = [];
  let part = '';
  let quoted = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === ';' && !quoted) {
      part += ';';
      i++;
      continue;
    }
    if (ch === '"' && text[i - 1] !== '\\') quoted = !quoted;
    if (!quoted && (ch === '[' || ch === '{')) depth++;
    if (!quoted && (ch === ']' || ch === '}')) depth--;
    if ((ch === ';' && !quoted && depth <= 0) || ch === '\n') {
      out.push(part);
      part = '';
    } else part += ch;
  }
  out.push(part);
  return out.map((c) => c.trim().replace(/^\//, '')).filter(Boolean);
};

// when saving again, a literal ";" must become "\;" again
export const escapeCommand = (cmd: string): string => {
  const parts = splitCommands(cmd);
  // only protects text commands; in the others, ";" separates steps
  const isText =
    /^(say|me|tell|msg|w|title)\b/.test(cmd) && !/;\s*\//.test(cmd);
  return isText && parts.length > 1 ? cmd.replace(/;/g, '\\;') : cmd;
};

// "stick" -> "minecraft:stick"; empty = no item
export const normalizeItem = (text: string) => {
  const id = text.trim().toLowerCase();
  return !id || id.includes(':') ? id : `minecraft:${id}`;
};
export const itemExists = (id: string) => ItemTypes.get(id) !== undefined;
export const findByItem = (id: string) => loadAll().find((c) => c.item === id);

// ---------- execution ----------
const later = (fn: () => void, seconds: number) =>
  seconds > 0
    ? system.runTimeout(fn, Math.max(1, Math.round(seconds * 20)))
    : system.run(fn);

// sends to all targets (skips those who left)
const send = (targets: Player[], message: string | RawMessage) => {
  for (const t of targets) {
    try {
      t.sendMessage(message);
    } catch {
      // player left
    }
  }
};

// run notice: can be disabled per command
const notify = (c: Saved, targets: Player[], fallback: string) => {
  if (c.feedback === false) return;
  if (!c.successMessage) {
    send(targets, { translate: fallback, with: [c.name] });
    return;
  }
  for (const t of targets) {
    try {
      t.sendMessage(c.successMessage.replaceAll('{player}', t.name));
    } catch {
      // player left
    }
  }
};

// errors go to the console; chat only with feedback on. step 0 = failure outside a step
const reportError = (
  c: Saved,
  targets: Player[],
  step: number,
  cmd: string,
  reason: string | RawMessage,
) => {
  console.warn(
    `[bs:run] ${c.name}: step ${step} /${cmd}: ${JSON.stringify(reason)}`,
  );
  if (c.feedback === false) return;
  if (c.errorMessage) send(targets, `§c${c.errorMessage}`);
  if (step > 0) {
    send(targets, {
      translate: 'menu.step_error',
      with: [String(step), cmd],
    });
  }
  send(
    targets,
    typeof reason === 'string' ? `§7${reason}` : { rawtext: [reason] },
  );
};

type Vars = Record<string, string>;

// {player} {x} {y} {z} {dim}; events add {block} {target} {bx} {by} {bz}, blockAbove adds {above}
const fill = (cmd: string, p: Player, vars: Vars) => {
  const at = p.location;
  const values: Record<string, string> = {
    player: p.name.includes(' ') ? `"${p.name}"` : p.name,
    x: String(Math.floor(at.x)),
    y: String(Math.floor(at.y)),
    z: String(Math.floor(at.z)),
    dim: p.dimension.id.replace('minecraft:', ''),
    ...vars,
  };
  // unknown names stay as typed
  return cmd.replace(/\{(\w+)\}/g, (all, k: string) => values[k] ?? all);
};

interface Result {
  error?: string | RawMessage; // undefined = success
  failed: Player[]; // targets that still need to retry
}

const tryRun = (
  cmd: string,
  targets: Player[],
  dim: Dimension,
  vars: Vars,
): Result => {
  const failed: Player[] = [];
  try {
    // handled here so a step can stop another run reliably
    const stop = /^bs:stop(?:\s+"?([^"]*?)"?)?\s*$/.exec(cmd);
    if (stop) {
      const name = stop[1] || undefined;
      // same rule as the chat command: regular players stop only their own
      if (!targets.length || targets.some(isAdmin)) stopRuns(name);
      else targets.forEach((t) => stopRuns(name, t.id));
      return { failed };
    }
    if (!targets.length) {
      return dim.runCommand(cmd).successCount > 0
        ? { failed }
        : { failed, error: { translate: 'menu.no_effect' } };
    }
    const online = targets.filter((t) => t.isValid);
    // everyone left: don't run the command without a target
    if (!online.length) {
      return { failed, error: { translate: 'menu.no_target' } };
    }
    for (const t of online) {
      if (t.runCommand(fill(cmd, t, vars)).successCount === 0) failed.push(t);
    }
    return failed.length
      ? { failed, error: { translate: 'menu.no_effect' } }
      : { failed };
  } catch (e) {
    // the game's own message (unknown command, syntax error...)
    return { failed, error: e instanceof Error ? e.message : String(e) };
  }
};

// runs in progress, for /bs:stop
interface Run {
  name: string;
  owner?: string; // id of whoever started it
  cancelled: boolean;
  key: string; // command + targets, to avoid running twice at once
}
const running = new Set<Run>();

// returns how many runs were stopped
export function stopRuns(name?: string, owner?: string): number {
  let count = 0;
  for (const run of running) {
    if (name && run.name.toLowerCase() !== name.toLowerCase()) continue;
    if (owner && run.owner !== owner) continue;
    run.cancelled = true;
    running.delete(run);
    count++;
  }
  for (const [key, loop] of loops) {
    if (name && loop.name.toLowerCase() !== name.toLowerCase()) continue;
    if (owner && loop.owner !== owner) continue;
    system.clearRun(loop.id);
    loops.delete(key);
    count++;
  }
  return count;
}

// repeats the step; each repetition retries until it works or times out
function runStep(
  s: Step,
  run: Run,
  targets: Player[],
  dim: Dimension,
  vars: Vars,
  done: (error?: string | RawMessage) => void,
) {
  const limit = Math.round((s.timeout ?? 0) * 20);
  let left = s.repeat ?? 1;
  let started = system.currentTick;

  let waiting = targets;

  let reported = false; // endless steps report only the first round

  const attempt = () => {
    if (run.cancelled) return;
    // everyone left: an endless run would never end by itself
    if (s.infinite && targets.length && !targets.some((t) => t.isValid)) {
      run.cancelled = true;
      running.delete(run);
      return;
    }
    const { error, failed } = tryRun(s.cmd, waiting, dim, vars);
    if (run.cancelled) return; // the step stopped its own run
    if (error && system.currentTick - started < limit) {
      // those who already succeeded don't run it again
      if (failed.length) waiting = failed;
      system.runTimeout(attempt, 5);
      return;
    }
    if (s.infinite) {
      // a failed round does not end the loop; the chain moves on once
      if (!reported) {
        reported = true;
        done(error);
      }
    } else if (error) {
      return done(error);
    } else if (--left <= 0) {
      return done();
    }
    const wait = Math.max(1, Math.round((s.interval ?? 0) * 20));
    system.runTimeout(() => {
      started = system.currentTick;
      waiting = targets;
      attempt();
    }, wait);
  };
  attempt();
}

const runKey = (c: Saved, targets: Player[], dim: Dimension) =>
  `${c.name}:${targets.length ? targets.map((t) => t.id).join() : dim.id}`;

// sequences and repetitions take time: they don't restart while running
const isBusy = (c: Saved, key: string) => {
  const steps = getSteps(c);
  const single = steps.length < 2 && (steps[0]?.repeat ?? 1) < 2;
  if (single && !hasInfinite(c)) return false;
  return [...running].some((r) => r.key === key);
};

function runSteps(
  c: Saved,
  targets: Player[],
  dim: Dimension,
  owner: string | undefined,
  vars: Vars,
) {
  const steps = getSteps(c);
  const key = runKey(c, targets, dim);
  const run: Run = { name: c.name, owner, cancelled: false, key };
  running.add(run);
  let pending = steps.length;
  let failed = false;

  // called once per step; the last one sends the success notice
  const finish = (i: number, error?: string | RawMessage) => {
    if (error) {
      failed = true;
      reportError(c, targets, i + 1, steps[i].cmd, error);
    }
    if (--pending > 0) return;
    // endless runs stay listed until they are stopped
    if (!steps.some((s) => s.infinite)) running.delete(run);
    if (!failed) notify(c, targets, 'menu.executed');
  };

  if (c.chain) {
    // sequential: the delay counts from the previous step
    let prevOk = true;
    const next = (i: number) => {
      if (i >= steps.length) return;
      const s = steps[i];

      // dependent: skips (without waiting) if the previous one failed
      if (i > 0 && s.dependent && !prevOk) {
        failed = true;
        if (c.feedback !== false) {
          send(targets, {
            translate: 'menu.step_skipped',
            with: [String(i + 1)],
          });
        }
        finish(i);
        next(i + 1);
        return;
      }

      later(() => {
        runStep(s, run, targets, dim, vars, (error) => {
          prevOk = !error;
          finish(i, error);
          next(i + 1);
        });
      }, s.delay);
    };
    next(0);
    return;
  }

  // no chain: all start together, each after its own delay
  steps.forEach((s, i) => {
    later(
      () => runStep(s, run, targets, dim, vars, (e) => finish(i, e)),
      s.delay,
    );
  });
}

// targets: players who get teleported / run the command
// dim: dimension used when there is no target (command block)
export function execute(
  c: Saved,
  targets: Player[],
  dim: Dimension,
  owner?: string,
  overlap = false, // allows starting even if already running
  vars: Vars = {},
  quiet = false, // no "already running" message (events)
): boolean {
  try {
    if (c.kind === 'teleport') {
      if (!c.pos || !targets.length) return false;
      const dimension = findDimension(c.dim ?? 'overworld');
      if (!dimension) {
        if (c.feedback !== false) {
          send(targets, {
            translate: 'menu.dim_missing',
            with: [c.dim ?? ''],
          });
        }
        return false;
      }
      for (const t of targets) {
        if (t.isValid) t.teleport(c.pos, { dimension });
      }
      notify(c, targets, 'menu.teleported');
      return true;
    }

    if (!getSteps(c).length) return false;
    // an endless run is never duplicated
    if ((!overlap || hasInfinite(c)) && isBusy(c, runKey(c, targets, dim))) {
      if (!quiet && c.feedback !== false)
        send(targets, { translate: 'menu.already_running', with: [c.name] });
      return false;
    }
    runSteps(c, targets, dim, owner, vars);
    return true;
  } catch (e) {
    reportError(c, targets, 0, c.name, String(e));
    return false;
  }
}

// ---------- permission and cooldown ----------
const readyAt = new Map<string, number>(); // command:player -> tick
export function trigger(
  c: Saved,
  caller: Player | undefined,
  targets: Player[],
  dim: Dimension,
  overlap = false,
): boolean {
  if (caller) {
    if (!canUse(caller, c)) {
      caller.sendMessage({ translate: 'menu.no_permission' });
      return false;
    }
    const key = `${c.name}:${caller.id}`;
    const left = (readyAt.get(key) ?? 0) - system.currentTick;
    if (c.cooldown && left > 0) {
      caller.sendMessage({
        translate: 'menu.cooldown',
        with: [String(Math.ceil(left / 20))],
      });
      return false;
    }
  }
  // a regular player only affects themselves (blocks "/bs:run name @a")
  const final = caller && !isAdmin(caller) ? [caller] : targets;
  const started = execute(c, final, dim, caller?.id, overlap);
  if (started && caller && c.cooldown) {
    const key = `${c.name}:${caller.id}`;
    readyAt.set(key, system.currentTick + c.cooldown * 20);
  }
  return started;
}

// ---------- item loops (toggle mode) ----------
const loops = new Map<string, { name: string; owner: string; id: number }>();

// first use starts the loop, the next one stops it (so does /bs:stop)
export function toggleLoop(c: Saved, p: Player) {
  const key = `${c.name}:${p.id}`;
  const say = (translate: string) => {
    if (c.feedback !== false) p.sendMessage({ translate, with: [c.name] });
  };
  if (loops.has(key)) {
    stopRuns(c.name, p.id);
    say('menu.loop_off');
    return;
  }
  // permission and cooldown are checked only when starting
  if (!trigger(c, p, [p], p.dimension)) return;
  const silent: Saved = { ...c, feedback: false }; // no notice every cycle
  const id = system.runInterval(() => {
    if (!p.isValid) {
      stopRuns(c.name, p.id);
      return;
    }
    // waits for the previous cycle (delays, repetitions) to finish
    if ([...running].some((r) => r.key === runKey(c, [p], p.dimension))) return;
    execute(silent, [p], p.dimension, p.id, true);
  }, c.itemInterval ?? ITEM_INTERVAL);
  loops.set(key, { name: c.name, owner: p.id, id });
  say('menu.loop_on');
}
