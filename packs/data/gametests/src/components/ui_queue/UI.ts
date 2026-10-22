/**
 * UI Pipeline: title-based UI transport for JSON UI (Minecraft Bedrock, Script API).
 *
 * PIPELINE (per player, runs every tick)
 *   1. INTAKE     addUI / addUIFast / queueValue / queueSub / clearChannel only record the
 *                 DESIRED value of a channel. Nothing is sent from here.
 *   2. COALESCE   one slot per channel (identity = marker/key). A new value replaces the
 *                 pending one; a value equal to what the client already holds cancels it.
 *   3. EXPIRE     a channel with a `hold` is cleared (marker + empty payload) when it ends.
 *   4. SCHEDULE   picks ONE channel whose desired value differs from what the client holds:
 *                 fast channels first, then by order of arrival.
 *   5. TRANSMIT   at most one setTitle per player per UI_CONFIG.minGapTicks. Exclusive
 *                 titles (showTitle) go before channels.
 *
 *  Why it does not blink: the pipeline compares desired vs "sent" PER CHANNEL, so a value
 *  the client already has is never sent again, no matter what other channel was sent in
 *  between. Every channel send uses the same title times (UI_CONFIG.eventTitle), so the
 *  client is never re-timed between sends.
 *  Resync (respawn, dimension change): the pipeline forgets what the client holds and
 *  re-emits every non-empty channel, one per tick.
 *
 * ASSUMPTIONS ABOUT THE JSON UI (Preserve Title Texts pattern)
 *   - each consumer filters by its own prefix and keeps its last text until a new title of
 *     the same prefix arrives (a title of another channel does not erase it);
 *   - a channel with empty payload (e.g. "bs:biome_find:") hides its consumer.
 *
 * TWO KINDS OF TITLES
 *   CHANNELS (non-exclusive, share the screen through the JSON UI)
 *      addUI(marker, payload)              queue lane. Stays until replaced.
 *      addUIFast(marker, payload, {hold})  priority lane. Goes before the queue lane and is
 *                                          cleared by the pipeline after `hold` ticks
 *                                          (default UI_CONFIG.fastHoldTicks, 0 = until replaced).
 *                                          The hold starts when it is actually sent and calling
 *                                          it again with the same text does not renew it.
 *      clearChannel(marker)                clears a channel now.
 *   EXCLUSIVE TITLES (showTitle / ui_fast / ui_title scriptevents)
 *      They take the whole title channel for N ticks with a mode (below). While one is on
 *      screen the channels wait (UI_CONFIG.pauseQueueDuringTitle).
 *
 * TIMED TITLE MODES (exclusive titles)
 *      replace : default. Any new title cuts this one.
 *      yield   : long title. Leaves the screen for a shorter title (duration
 *                smaller than the time it has left) and comes back afterwards,
 *                resuming where it stopped.
 *      locked  : never cut. Everything else waits until it ends.
 *      normal  : respects its own time. Stays one slice (UI_CONFIG.normalSliceTicks)
 *                on screen; if another title is waiting it steps out to make room
 *                for the MOST RECENT one and comes back later with the time it had
 *                left.
 *      timed   : like normal, but the duration is a DEADLINE counted from the
 *                moment the title is sent. Time spent hidden still counts, and a
 *                title whose deadline passes while hidden is dropped.
 *      short   : short title (duration capped at UI_CONFIG.shortMaxTicks). Takes
 *                the screen immediately, suspends yield/normal/timed (they come
 *                back afterwards) and is not cut by anything else.
 *    Titles sent in the same tick are held and enter by priority: 'short' first,
 *    then from the shortest to the longest duration.
 *    IDENTITY: a title is identified by its `namespace` when it has one,
 *    otherwise by its `key`. A new title with the same identity REPLACES the
 *    previous one (on screen, suspended, waiting or sent in the same tick).
 *    Each showTitle call on the title that is on screen is sent again (it is an
 *    explicit send; the library never repeats it on its own).
 *
 * scriptevents
 *      ui_load:<id> <value>                       channel (id = identity)
 *      ui_load_script:<id> <target>|<value>       target = entity id
 *      ui_sub_load:<id> <value>                   subtitle of the <id> value
 *      ui_sub_load_script:<id> <target>|<value>
 *      ui:set <prefix> <id> <value...>            legacy format
 *      ui_fast:<mode> <duration>|<key>|<namespace>|<text>
 *      ui_fast_script:<mode> <target>|<duration>|<key>|<namespace>|<text>
 *      ui_title:<mode> <duration>|<key>|<text>    (same, without namespace)
 *      ui_title_script:<mode> <target>|<duration>|<key>|<text>
 *      <ns>:clear [identity]     <ns>_script:clear <target>|[identity]
 *                                (<ns> = ui_fast or ui_title)
 *    <mode> = replace, yield|long, locked|lock, normal, timed|deadline, short.
 *    <namespace> is a prefix placed BEFORE the text exactly as written (e.g.
 *    "hud_hp:"); it may be empty and it is also the identity of the title.
 */
import {
  Player,
  RawMessage,
  TitleDisplayOptions,
  system,
  world,
  ScriptEventCommandMessageAfterEvent,
  PlayerSpawnAfterEvent,
  PlayerLeaveAfterEvent,
} from '@minecraft/server';

export const UI_CONFIG = {
  /** Times used by every channel send. Same as the game defaults. Never vary them between sends. */
  eventTitle: { fadeInDuration: 10, stayDuration: 70, fadeOutDuration: 20 },
  /** Kept for compatibility. Channels are bounded by the number of distinct markers. */
  maxQueued: 200,
  /** Limit of timed titles waiting or suspended (the oldest is dropped). */
  maxPendingTitles: 50,
  /** 'normal' and 'timed' modes: ticks on screen before yielding to the most recent waiting title. */
  normalSliceTicks: 20,
  /** 'short' mode: maximum duration in ticks (longer values are reduced to this). */
  shortMaxTicks: 20,
  /** Channels wait while an exclusive title is on screen. */
  pauseQueueDuringTitle: true,
  /** Minimum ticks between two setTitle calls for the same player. Raise to 2 if the JSON UI misses updates. */
  minGapTicks: 1,
  /** addUIFast default hold in ticks (20 = 1 s). 0 = until replaced. */
  fastHoldTicks: 100,
  /**
   * Re-emit every channel once an exclusive title leaves the screen. Leave false when the
   * JSON UI keeps each prefix's text; turn on if channels vanish after an exclusive title.
   */
  restoreAfterTitle: false,
};

export type TitleMode = 'replace' | 'yield' | 'locked' | 'normal' | 'timed' | 'short';

export interface TimedTitleOptions {
  /** Duration in ticks (20 = 1 second). */
  duration: number;
  /** Default: 'replace'. */
  mode?: TitleMode;
  /**
   * Identifies the title when there is no namespace; a new title with the same key
   * replaces the previous one. Not part of the text.
   */
  key?: string;
  /**
   * Prefix placed before the text exactly as written (e.g. "hud:"). It is also the
   * title's identity and takes priority over `key`.
   */
  namespace?: string;
  subtitle?: TitleDisplayOptions['subtitle'];
}

/**
 * Accepts either `{ duration, mode, key, namespace, subtitle }` or a Minecraft
 * TitleDisplayOptions. Without `duration`, it comes from fadeIn + stay + fadeOut
 * (game defaults: 10 + 70 + 20 ticks). The fades themselves are not played.
 */
export type ShowTitleOptions = Partial<Omit<TimedTitleOptions, 'subtitle'>> & Partial<TitleDisplayOptions>;

export interface FastOptions {
  /** Ticks the value stays before the pipeline clears the channel. Default: UI_CONFIG.fastHoldTicks. 0 = until replaced. */
  hold?: number;
}

const DEFAULT_FADE_IN = 10;
const DEFAULT_STAY = 70;
const DEFAULT_FADE_OUT = 20;

/** One slot of the pipeline: what the script WANTS on screen vs what the client HAS. */
interface Channel {
  key: string;
  /** Prefix of the channel. Its text with empty payload is the "clear" value. */
  marker?: string;
  /** Desired title text. */
  text?: string;
  sub?: string;
  /** Priority lane. */
  fast: boolean;
  /** Ticks the value stays after being sent (0 = until replaced). */
  hold: number;
  /** Tick at which the pipeline clears the channel (Infinity = never). */
  expiresAt: number;
  /** Signature of what the client holds for this channel (undefined = unknown). */
  sent?: string;
  /** 0 = nothing pending; otherwise arrival order of the pending change. */
  order: number;
}

interface TimedTitle {
  key?: string;
  text: string | RawMessage;
  subtitle?: TitleDisplayOptions['subtitle'];
  mode: TitleMode;
  duration: number;
  /** Ticks still missing (updated when the title is suspended). Not used by 'timed'. */
  remaining: number;
  /** Tick at which the current `remaining` started counting. */
  startedAt: number;
  /** Tick at which a 'timed' title expires (sent tick + duration). */
  expiresAt: number;
  /** Tick at which the current stint on screen began (base of the 'normal'/'timed' slice). */
  sliceStart: number;
}

type TitleInput = Omit<TimedTitle, 'remaining' | 'startedAt' | 'expiresAt' | 'sliceStart'>;

/** Accepts raw text or a quoted JSON string; anything else passes through untouched. */
function normalizeInput(input: unknown): string {
  if (typeof input !== 'string') return String(input);
  try {
    const parsed: unknown = JSON.parse(input);
    if (typeof parsed === 'string') return parsed;
  } catch {
    // not JSON: use the raw text
  }
  return input;
}

function eventName(id: string): string {
  return id.slice(id.indexOf(':') + 1);
}

function withNamespace(namespace: string | undefined, text: string | RawMessage): string | RawMessage {
  if (!namespace) return text;
  return typeof text === 'string' ? namespace + text : { rawtext: [{ text: namespace }, text] };
}

// ---------------------------------------------------------------------------
// Exclusive title scheduler (decides WHICH title is on screen; never sends anything)
// ---------------------------------------------------------------------------
class TitleScheduler {
  private current?: TimedTitle;
  private stack: TimedTitle[] = []; // suspended (the last one out is the first one back)
  private pending: TimedTitle[] = []; // waiting for the screen, in arrival order
  private inbox: TimedTitle[] = []; // arrived this tick and not sorted yet

  constructor(
    /** The title that is on screen changed (or was asked again): it must be sent. */
    private readonly onChange: () => void,
    /** The title on screen was removed without a replacement: wipe the client. */
    private readonly wipe: () => void,
  ) {}

  get active(): boolean {
    return this.current !== undefined;
  }

  /** The title that must be on the client now, with the time it has left. */
  peek(now: number): { title: TimedTitle; stay: number } | undefined {
    const cur = this.current;
    if (!cur) return undefined;
    return { title: cur, stay: Math.max(1, this.left(cur, now)) };
  }

  /** Ticks the title still has. 'timed' counts from its deadline, the others only while shown. */
  private left(title: TimedTitle, now: number): number {
    if (title.mode === 'timed') return title.expiresAt - now;
    return title.remaining - (now - title.startedAt);
  }

  show(input: TitleInput, now: number): void {
    const title: TimedTitle = {
      ...input,
      remaining: input.duration,
      startedAt: now,
      expiresAt: now + input.duration,
      sliceStart: now,
    };
    if (title.key !== undefined && this.updateByKey(title, now)) return;
    this.inbox.push(title);
  }

  /** Called every tick: ends what finished, sorts new arrivals and decides who enters. */
  update(now: number): void {
    if (this.current && this.left(this.current, now) <= 0) this.current = undefined;
    this.dropExpired(now);
    this.flush(now);
    this.resolve(now);
  }

  clear(key: string | undefined, now: number): void {
    if (key === undefined) {
      const hadCurrent = this.current !== undefined;
      this.current = undefined;
      this.stack = [];
      this.pending = [];
      this.inbox = [];
      if (hadCurrent) this.wipe();
      return;
    }
    this.inbox = this.inbox.filter((t) => t.key !== key);
    this.stack = this.stack.filter((t) => t.key !== key);
    this.pending = this.pending.filter((t) => t.key !== key);
    if (this.current?.key === key) {
      this.current = undefined;
      this.wipe();
      this.resolve(now);
    }
  }

  /** Sends the current title again (respawn, dimension change). */
  resend(now: number): void {
    const cur = this.current;
    if (!cur) return;
    cur.remaining = Math.max(1, this.left(cur, now));
    cur.startedAt = now;
    this.onChange();
  }

  /** Same identity: replace instead of duplicating. A call on the current title is sent again. */
  private updateByKey(incoming: TimedTitle, now: number): boolean {
    const cur = this.current;
    if (cur && cur.key === incoming.key) {
      cur.text = incoming.text;
      cur.subtitle = incoming.subtitle;
      cur.mode = incoming.mode;
      cur.duration = incoming.duration;
      cur.remaining = incoming.duration; // renews the time; the slice (sliceStart) keeps counting
      cur.startedAt = now;
      cur.expiresAt = incoming.expiresAt;
      this.onChange();
      return true;
    }
    const replaceIn = (list: TimedTitle[]): boolean => {
      const i = list.findIndex((t) => t.key === incoming.key);
      if (i === -1) return false;
      list[i] = incoming;
      return true;
    };
    return replaceIn(this.inbox) || replaceIn(this.stack) || replaceIn(this.pending);
  }

  /** 'timed' titles whose deadline passed while they were hidden are dropped. */
  private dropExpired(now: number): void {
    const alive = (t: TimedTitle): boolean => t.mode !== 'timed' || t.expiresAt > now;
    this.inbox = this.inbox.filter(alive);
    this.stack = this.stack.filter(alive);
    this.pending = this.pending.filter(alive);
  }

  /** Same-tick titles: 'short' first, then from the shortest to the longest. */
  private flush(now: number): void {
    if (this.inbox.length === 0) return;
    const batch = this.inbox.splice(0).sort((a, b) => {
      const shortA = a.mode === 'short' ? 0 : 1;
      const shortB = b.mode === 'short' ? 0 : 1;
      return shortA - shortB || a.duration - b.duration;
    });
    const [first, ...rest] = batch;
    this.place(first, now);
    for (const title of rest) this.enqueue(title); // wait their turn, already in priority order
  }

  private place(title: TimedTitle, now: number): void {
    const cur = this.current;
    if (!cur) {
      this.start(title, now);
      return;
    }
    if (cur.mode === 'locked') {
      this.enqueue(title);
      return;
    }
    if (title.mode === 'short') {
      if (cur.mode === 'short') {
        this.enqueue(title);
      } else {
        this.preempt(now);
        this.start(title, now);
      }
      return;
    }
    if (cur.mode === 'replace') {
      this.start(title, now); // cuts the current one
    } else if (cur.mode === 'yield' && title.duration < this.left(cur, now)) {
      this.suspend(now);
      this.start(title, now);
    } else {
      this.enqueue(title); // current 'normal', 'timed' and 'short' respect their own time
    }
  }

  private resolve(now: number): void {
    for (;;) {
      const cur = this.current;
      if (!cur) {
        const next = this.takeNext();
        if (!next) return;
        this.start(next, now);
        continue;
      }
      const i = this.preemptorIndex(cur, now);
      if (i === -1) return;
      const [next] = this.pending.splice(i, 1);
      this.preempt(now);
      this.start(next, now);
    }
  }

  /** Which waiting title must take the current one off the screen right now (-1 = none). */
  private preemptorIndex(cur: TimedTitle, now: number): number {
    if (cur.mode === 'locked') return -1;
    if (cur.mode !== 'short') {
      const short = this.shortestShortIndex();
      if (short !== -1) return short;
    }
    if (cur.mode === 'yield') {
      const left = this.left(cur, now);
      return this.pending.findIndex((p) => p.duration < left);
    }
    if (
      (cur.mode === 'normal' || cur.mode === 'timed') &&
      this.pending.length > 0 &&
      now - cur.sliceStart >= UI_CONFIG.normalSliceTicks
    ) {
      return this.pending.length - 1; // the most recent one
    }
    return -1;
  }

  private shortestShortIndex(): number {
    let best = -1;
    for (let i = 0; i < this.pending.length; i++) {
      const p = this.pending[i];
      if (p.mode === 'short' && (best === -1 || p.duration < this.pending[best].duration)) best = i;
    }
    return best;
  }

  /** Next title when the screen is free: short ones, then the suspended ones, then the queue. */
  private takeNext(): TimedTitle | undefined {
    const short = this.shortestShortIndex();
    if (short !== -1) return this.pending.splice(short, 1)[0];
    return this.stack.pop() ?? this.pending.shift();
  }

  /** Takes the current title off the screen: 'replace' is discarded, the others come back later. */
  private preempt(now: number): void {
    const cur = this.current;
    if (!cur) return;
    if (cur.mode === 'replace') this.current = undefined;
    else this.suspend(now);
  }

  private suspend(now: number): void {
    const cur = this.current;
    if (!cur) return;
    cur.remaining = Math.max(1, this.left(cur, now));
    this.stack.push(cur);
    if (this.stack.length > UI_CONFIG.maxPendingTitles) this.stack.shift();
    this.current = undefined;
  }

  private start(title: TimedTitle, now: number): void {
    title.startedAt = now;
    title.sliceStart = now;
    this.current = title;
    this.onChange();
  }

  private enqueue(title: TimedTitle): void {
    this.pending.push(title);
    if (this.pending.length > UI_CONFIG.maxPendingTitles) this.pending.shift();
  }
}

// ---------------------------------------------------------------------------
// Per-player UI
// ---------------------------------------------------------------------------
export class UI {
  private static instances = new Map<string, UI>();

  readonly id: string;
  source: Player;

  private channels = new Map<string, Channel>();
  private orderCounter = 0;
  private titles: TitleScheduler;
  private titleDirty = false;
  private wipePending = false;
  private wasTitleActive = false;
  private lastSentTick = -1000;
  private lastDimension?: string;

  private constructor(player: Player) {
    this.id = player.id;
    this.source = player;
    this.titles = new TitleScheduler(
      () => {
        this.titleDirty = true;
      },
      () => {
        this.titleDirty = false;
        this.wipePending = true;
      },
    );
    UI.instances.set(this.id, this);
    ensureLoop();
  }

  static getUI(player: Player): UI {
    let ui = UI.instances.get(player.id);
    if (!ui) ui = new UI(player);
    ui.source = player; // keeps the reference valid after respawn
    return ui;
  }

  static removeUI(playerId: string): void {
    const ui = UI.instances.get(playerId);
    if (!ui) return;
    ui.channels.clear();
    ui.titles.clear(undefined, system.currentTick);
    UI.instances.delete(playerId);
  }

  static all(): IterableIterator<UI> {
    return UI.instances.values();
  }

  // --- 1. INTAKE: channels ------------------------------------------------------
  /** Queue lane. Stays until replaced. The marker is the channel identity. */
  addUI(marker: string, payload: string): void {
    this.put(marker, `${marker}${payload}`, { marker, fast: false, hold: 0 });
  }

  /**
   * Priority lane. Goes before the queue lane and is cleared (marker + empty payload) after
   * `hold` ticks, counted from the moment it is actually sent. Same text again = no-op.
   */
  addUIFast(marker: string, payload: string, options: FastOptions = {}): void {
    const hold = Math.max(0, Math.floor(options.hold ?? UI_CONFIG.fastHoldTicks));
    this.put(marker, `${marker}${payload}`, { marker, fast: true, hold });
  }

  /** Clears a channel now (sends marker + empty payload once). */
  clearChannel(marker: string): void {
    const ch = this.channel(marker);
    ch.marker ??= marker;
    this.setClear(ch);
  }

  /** Channel whose title text is exactly `text`; `key` is its identity (legacy channel id). */
  queueValue(key: string, text: string): void {
    this.put(key, text, { fast: false, hold: 0 });
  }

  /** Subtitle that goes with the value of `key`; it is sent together with its title. */
  queueSub(key: string, sub: string): void {
    const ch = this.channel(key);
    ch.sub = sub;
    this.markPending(ch);
  }

  private channel(key: string): Channel {
    let ch = this.channels.get(key);
    if (!ch) {
      ch = { key, fast: false, hold: 0, expiresAt: Infinity, order: 0 };
      this.channels.set(key, ch);
    }
    return ch;
  }

  // --- 2. COALESCE --------------------------------------------------------------
  private put(key: string, text: string, o: { marker?: string; fast: boolean; hold: number }): void {
    const ch = this.channel(key);
    if (o.marker !== undefined) ch.marker = o.marker;
    ch.fast = o.fast;
    ch.hold = o.hold;
    ch.text = text;
    if (o.hold === 0) ch.expiresAt = Infinity;
    this.markPending(ch);
    // Already on the client and the hold was lost (e.g. its clear was still waiting): start it now.
    if (ch.order === 0 && o.hold > 0 && ch.expiresAt === Infinity && !this.isClear(ch)) {
      ch.expiresAt = system.currentTick + o.hold;
    }
  }

  private signature(ch: Channel): string {
    return `${ch.text ?? ''}\u0000${ch.sub ?? ''}`;
  }

  private isClear(ch: Channel): boolean {
    return ch.text === (ch.marker ?? '');
  }

  /** Pending = desired differs from what the client holds. Equal = nothing to send. */
  private markPending(ch: Channel): void {
    if (ch.text === undefined || this.signature(ch) === ch.sent) {
      ch.order = 0;
      return;
    }
    if (ch.order === 0) ch.order = ++this.orderCounter;
  }

  private setClear(ch: Channel): void {
    ch.expiresAt = Infinity;
    ch.text = ch.marker ?? '';
    ch.sub = undefined;
    this.markPending(ch);
  }

  /** The client lost its state (respawn, dimension change): everything non-empty must go out again. */
  private invalidate(): void {
    for (const ch of this.channels.values()) {
      if (ch.text === undefined) continue;
      ch.sent = this.isClear(ch) ? this.signature(ch) : undefined;
      this.markPending(ch);
    }
  }

  // --- exclusive titles ---------------------------------------------------------
  showTitle(text: string | RawMessage, options: ShowTitleOptions = {}): void {
    const mode = options.mode ?? 'replace';
    const total =
      options.duration ??
      (options.fadeInDuration ?? DEFAULT_FADE_IN) +
        (options.stayDuration ?? DEFAULT_STAY) +
        (options.fadeOutDuration ?? DEFAULT_FADE_OUT);
    if (!Number.isFinite(total)) return;
    let duration = Math.max(1, Math.floor(total));
    if (mode === 'short') duration = Math.max(1, Math.min(duration, UI_CONFIG.shortMaxTicks));
    this.titles.show(
      {
        text: withNamespace(options.namespace, text),
        subtitle: options.subtitle,
        mode,
        duration,
        key: options.namespace || options.key, // identity: the namespace wins over the key
      },
      system.currentTick,
    );
  }

  /** Takes an identity (the namespace, or the key when there is no namespace). Without one it clears everything (current, suspended and waiting). */
  clearTitle(key?: string): void {
    this.titles.clear(key, system.currentTick);
  }

  get isTitleActive(): boolean {
    return this.titles.active;
  }

  // --- the tick: EXPIRE -> SCHEDULE -> TRANSMIT -------------------------------------
  /** @internal Called every tick by the loop. */
  flush(now: number = system.currentTick): void {
    const player = this.source;
    if (!player?.isValid) return;

    const dimension = player.dimension.id;
    if (this.lastDimension !== undefined && this.lastDimension !== dimension) this.resync(now);
    this.lastDimension = dimension;

    this.titles.update(now);

    const active = this.titles.active;
    if (this.wasTitleActive && !active && UI_CONFIG.restoreAfterTitle) this.invalidate();
    this.wasTitleActive = active;

    this.expire(now);
    this.transmit(now);
  }

  /** Alias kept for the loop and for callers that tick manually. */
  tick(now: number): void {
    this.flush(now);
  }

  /** 3. EXPIRE: holds that ended turn into a clear. */
  private expire(now: number): void {
    for (const ch of this.channels.values()) {
      if (ch.expiresAt <= now) this.setClear(ch);
    }
  }

  /** 5. TRANSMIT: one setTitle per tick at most. */
  private transmit(now: number): void {
    if (now - this.lastSentTick < UI_CONFIG.minGapTicks) return;

    if (this.wipePending) {
      this.wipePending = false;
      this.lastSentTick = now;
      this.wipeNow();
      return;
    }

    if (this.titleDirty) {
      this.titleDirty = false;
      const shown = this.titles.peek(now);
      if (shown) {
        this.sendTimed(shown.title, shown.stay, now);
        return;
      }
    }

    if (this.titles.active && UI_CONFIG.pauseQueueDuringTitle) return;

    const next = this.pickNext();
    if (next) this.sendChannel(next, now);
  }

  /** 4. SCHEDULE: fast lane first, then arrival order. */
  private pickNext(): Channel | undefined {
    let best: Channel | undefined;
    for (const ch of this.channels.values()) {
      if (ch.order === 0 || ch.text === undefined) continue;
      if (!best || (ch.fast && !best.fast) || (ch.fast === best.fast && ch.order < best.order)) best = ch;
    }
    return best;
  }

  private sendChannel(ch: Channel, now: number): void {
    const options: TitleDisplayOptions = { ...UI_CONFIG.eventTitle };
    if (ch.sub !== undefined) options.subtitle = ch.sub;
    try {
      this.source.onScreenDisplay.setTitle(ch.text as string, options);
    } catch {
      return; // player still loading: it stays pending and is retried next tick
    }
    this.lastSentTick = now;
    ch.sent = this.signature(ch);
    ch.order = 0;
    if (ch.hold > 0 && !this.isClear(ch)) ch.expiresAt = now + ch.hold;
  }

  private sendTimed(title: TimedTitle, stay: number, now: number): void {
    this.lastSentTick = now;
    try {
      this.source.onScreenDisplay.setTitle(title.text, {
        fadeInDuration: 0,
        fadeOutDuration: 0,
        stayDuration: stay,
        subtitle: title.subtitle,
      });
    } catch {
      // player invalid or still loading
    }
  }

  private wipeNow(): void {
    try {
      this.source.runCommand('title @s clear');
    } catch {
      // ignore
    }
  }

  /** Sends everything the client may have lost again (respawn, dimension change). */
  resync(now: number = system.currentTick): void {
    this.titles.resend(now);
    this.invalidate();
  }
}

// ---------------------------------------------------------------------------
// Loop (starts by itself with the first UI; nothing to register)
// ---------------------------------------------------------------------------
let loopStarted = false;

function ensureLoop(): void {
  if (loopStarted) return;
  loopStarted = true;
  system.runInterval(() => {
    const now = system.currentTick;
    for (const ui of UI.all()) ui.flush(now);
  });
  world.afterEvents.playerLeave.subscribe(handlePlayerLeave);
}

// ---------------------------------------------------------------------------
// scriptevent handlers
// ---------------------------------------------------------------------------
function resolvePlayer(entityId: string): Player | undefined {
  try {
    const entity = world.getEntity(entityId);
    return entity instanceof Player ? entity : undefined;
  } catch {
    return undefined;
  }
}

function splitTarget(message: string): { target?: Player; rest: string } {
  const sep = message.indexOf('|');
  const token = sep === -1 ? message : message.slice(0, sep);
  const rest = sep === -1 ? '' : message.slice(sep + 1);
  return { target: resolvePlayer(token.trim()), rest };
}

/** ui:set <prefix> <id> <value...>  ->  value <id>, text "<prefix><id> <value...>" */
export function handleUILoadOld(s: ScriptEventCommandMessageAfterEvent): void {
  if (s.id !== 'ui:set' || !(s.sourceEntity instanceof Player)) return;
  const identifier = s.message.split(' ')[1];
  if (!identifier) return;
  UI.getUI(s.sourceEntity).queueValue(identifier, s.message.replace(' ', ''));
}

export function handleUILoadLegacy(s: ScriptEventCommandMessageAfterEvent): void {
  if (!(s.sourceEntity instanceof Player)) return;
  UI.getUI(s.sourceEntity).queueValue(eventName(s.id), normalizeInput(s.message));
}

export function handleUISubLoadLegacy(s: ScriptEventCommandMessageAfterEvent): void {
  if (!(s.sourceEntity instanceof Player)) return;
  UI.getUI(s.sourceEntity).queueSub(eventName(s.id), normalizeInput(s.message));
}

export function handleUILoad(s: ScriptEventCommandMessageAfterEvent): void {
  const { target, rest } = splitTarget(s.message);
  if (!target) return;
  UI.getUI(target).queueValue(eventName(s.id), normalizeInput(rest));
}

export function handleUISubLoad(s: ScriptEventCommandMessageAfterEvent): void {
  const { target, rest } = splitTarget(s.message);
  if (!target) return;
  UI.getUI(target).queueSub(eventName(s.id), normalizeInput(rest));
}

const TITLE_MODES = new Map<string, TitleMode>([
  ['replace', 'replace'],
  ['yield', 'yield'],
  ['long', 'yield'],
  ['locked', 'locked'],
  ['lock', 'locked'],
  ['normal', 'normal'],
  ['timed', 'timed'],
  ['deadline', 'timed'],
  ['short', 'short'],
]);

interface ParsedTitle {
  duration: number;
  key?: string;
  namespace?: string;
  text: string;
}

/**
 * "<duration>|<key>|<text>" or, with a namespace, "<duration>|<key>|<namespace>|<text>".
 * The text may contain "|".
 */
function parseTitleArgs(rest: string, withNamespaceField: boolean): ParsedTitle | undefined {
  const fields: string[] = [];
  let pos = 0;
  for (let i = 0; i < (withNamespaceField ? 3 : 2); i++) {
    const sep = rest.indexOf('|', pos);
    if (sep === -1) return undefined;
    fields.push(rest.slice(pos, sep));
    pos = sep + 1;
  }
  const duration = Number(fields[0]);
  if (!Number.isFinite(duration) || duration <= 0) return undefined;
  return {
    duration,
    key: fields[1].trim() || undefined,
    namespace: withNamespaceField ? fields[2] || undefined : undefined,
    text: normalizeInput(rest.slice(pos)),
  };
}

function applyTitleCommand(ui: UI, action: string, rest: string, withNamespaceField: boolean): void {
  if (action === 'clear') {
    ui.clearTitle(rest.trim() || undefined);
    return;
  }
  const mode = TITLE_MODES.get(action);
  if (!mode) return;
  const parsed = parseTitleArgs(rest, withNamespaceField);
  if (!parsed) return;
  ui.showTitle(parsed.text, { duration: parsed.duration, mode, key: parsed.key, namespace: parsed.namespace });
}

/** ui_title:<mode> <duration>|<key>|<text> */
export function handleTitle(s: ScriptEventCommandMessageAfterEvent): void {
  if (!(s.sourceEntity instanceof Player)) return;
  applyTitleCommand(UI.getUI(s.sourceEntity), eventName(s.id), s.message, false);
}

/** ui_title_script:<mode> <target>|<duration>|<key>|<text> */
export function handleTitleScript(s: ScriptEventCommandMessageAfterEvent): void {
  const { target, rest } = splitTarget(s.message);
  if (!target) return;
  applyTitleCommand(UI.getUI(target), eventName(s.id), rest, false);
}

/** ui_fast:<mode> <duration>|<key>|<namespace>|<text> */
export function handleFast(s: ScriptEventCommandMessageAfterEvent): void {
  if (!(s.sourceEntity instanceof Player)) return;
  applyTitleCommand(UI.getUI(s.sourceEntity), eventName(s.id), s.message, true);
}

/** ui_fast_script:<mode> <target>|<duration>|<key>|<namespace>|<text> */
export function handleFastScript(s: ScriptEventCommandMessageAfterEvent): void {
  const { target, rest } = splitTarget(s.message);
  if (!target) return;
  applyTitleCommand(UI.getUI(target), eventName(s.id), rest, true);
}

// ---------------------------------------------------------------------------
// Player and world events
// ---------------------------------------------------------------------------
export function handlePlayerSpawn(s: PlayerSpawnAfterEvent): void {
  UI.getUI(s.player).resync();
}

export function handleWorldLoad(): void {
  for (const player of world.getPlayers()) UI.getUI(player);
}

export function handlePlayerLeave(s: PlayerLeaveAfterEvent): void {
  UI.removeUI(s.playerId);
}

// ---------------------------------------------------------------------------
// Registration of the scriptevents (call once; the UI loop itself needs no registration)
// ---------------------------------------------------------------------------
let registered = false;

export function registerUIHandlers(): void {
  if (registered) return;
  registered = true;
  ensureLoop();

  const listen = (handler: (s: ScriptEventCommandMessageAfterEvent) => void, namespace: string): void => {
    system.afterEvents.scriptEventReceive.subscribe(handler, { namespaces: [namespace] });
  };

  // One namespace per handler: each event is handled exactly once.
  listen(handleUILoadLegacy, 'ui_load');
  listen(handleUILoad, 'ui_load_script');
  listen(handleUISubLoadLegacy, 'ui_sub_load');
  listen(handleUISubLoad, 'ui_sub_load_script');
  listen(handleUILoadOld, 'ui');
  listen(handleFast, 'ui_fast');
  listen(handleFastScript, 'ui_fast_script');
  listen(handleTitle, 'ui_title');
  listen(handleTitleScript, 'ui_title_script');

  world.afterEvents.playerSpawn.subscribe(handlePlayerSpawn);

  // Covers players already present when the world finishes loading.
  system.run(handleWorldLoad);
}
