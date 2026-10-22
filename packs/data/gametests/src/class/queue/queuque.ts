import {
  world,
  system,
  Player,
  PlayerLeaveAfterEvent,
  PlayerSpawnAfterEvent,
  RawMessage,
  TitleDisplayOptions,
} from "@minecraft/server";

/** Value or RawMessage structure that can be displayed on a panel. */
export type PanelValue = string | number | RawMessage | RawMessage[] | (string | RawMessage)[];

/** Display duration timing configuration (strict numbers for defaults). */
export interface DisplayTimeOptions {
  fadeInDuration: number;
  stayDuration: number;
  fadeOutDuration: number;
}

/** Configuration options for queue messages. */
export interface PanelMessageOptions {
  subtitle?: PanelValue;
  fadeInDuration?: number;
  stayDuration?: number;
  fadeOutDuration?: number;
  /**
   * Keep the message in the rotation after its first send, so it comes back
   * and never disappears from the HUD. Default: true.
   * Set false for one-shot toasts.
   */
  persist?: boolean;
  /** Auto-remove the message after N ticks. */
  timeoutTicks?: number;
  /**
   * Block the queue for the full stayDuration after sending this message
   * (nothing replaces it). Default: false (next message may replace it after `interval`).
   */
  exclusive?: boolean;
}

/** Configuration options for background rotating messages. */
export interface BackgroundOptions {
  subtitle?: PanelValue;
  timeoutTicks?: number;
  fadeInDuration?: number;
  stayDuration?: number;
  fadeOutDuration?: number;
}

/** Priority levels. Higher number = sent first. */
export enum Priority {
  LOW = 0,
  NORMAL = 1,
  HIGH = 2,
  CRITICAL = 3,
}

/** Accepts the enum or any custom number. */
export type PriorityLevel = Priority | number;

/** Normalizes Title / Subtitle values into a RawMessage or string. */
function normalizeMessageText(text: PanelValue): RawMessage | string {
  if (typeof text === "number") return String(text);
  if (Array.isArray(text)) {
    return { rawtext: text.map((t) => (typeof t === "string" ? { text: t } : t)) } as RawMessage;
  }
  return text;
}

/** Prepends the prefix to a normalized value. */
function withPrefix(prefix: string, value: RawMessage | string): RawMessage | string {
  if (typeof value === "string") return `${prefix}${value}`;
  const prefixObject: RawMessage = { text: prefix };
  if (Array.isArray(value.rawtext)) return { rawtext: [prefixObject, ...value.rawtext] };
  return { rawtext: [prefixObject, value] };
}

/** A single message sent to the HUD through the title channel. */
export class PanelMessage {
  public readonly prefix: string;
  public readonly createdAt: number;
  public value: RawMessage | string;
  public subtitle?: RawMessage | string;
  public options?: PanelMessageOptions;
  public priority: PriorityLevel;

  constructor(
    prefix: string,
    value: PanelValue,
    priority: PriorityLevel = Priority.NORMAL,
    options?: PanelMessageOptions
  ) {
    this.prefix = prefix;
    this.value = normalizeMessageText(value);
    this.subtitle = options?.subtitle !== undefined ? normalizeMessageText(options.subtitle) : undefined;
    this.options = options;
    this.priority = priority;
    this.createdAt = system.currentTick;
  }

  /** Final title object/string sent to the UI (prefix + value). */
  public get text(): RawMessage | string {
    return withPrefix(this.prefix, this.value);
  }
}

/** One channel (= one prefix) of a player's HUD. */
interface Channel {
  message: PanelMessage;
  signature: string;
  sentSignature?: string;
  dirty: boolean;
  persist: boolean;
  expiresAt?: number;
}

/**
 * Per-player title scheduler.
 *
 * The title is a single slot: every setTitle replaces the previous one.
 * So each prefix is a "channel" holding its latest value, and one tick loop decides what goes out:
 *  1. changed channels (dirty) go out first, by priority, spaced by `interval` ticks;
 *  2. when nothing changed, persistent channels are re-sent round-robin every `backgroundInterval`
 *     ticks, with a stay long enough to cover the gap (no blank frames).
 */
export class PanelQueue {
  private static readonly queues: Map<string, PanelQueue> = new Map();
  private static started: boolean = false;

  /** Default animation timing for title displays. */
  public static defaultTiming: DisplayTimeOptions = {
    fadeInDuration: 0,
    stayDuration: 10,
    fadeOutDuration: 0,
  };

  /** Minimum ticks between two sends (changed messages). */
  public static interval: number = 2;

  /** Ticks between rotation sends of persistent channels when nothing changed. */
  public static backgroundInterval: number = 20;

  private readonly channels: Map<string, Channel> = new Map();
  private rotationIndex: number = 0;
  private holdUntil: number = 0;
  private lastSendTick: number = -Infinity;

  private constructor(public readonly player: Player) {}

  /** Get (or create) the queue of a player. */
  public static for(player: Player): PanelQueue {
    let queue: PanelQueue | undefined = PanelQueue.queues.get(player.id);
    if (!queue) {
      queue = new PanelQueue(player);
      PanelQueue.queues.set(player.id, queue);
    }
    PanelQueue.start();
    return queue;
  }

  /** Starts the global processor and cleanup events (runs only once). */
  private static start(): void {
    if (PanelQueue.started) return;
    PanelQueue.started = true;

    system.runInterval((): void => {
      for (const queue of PanelQueue.queues.values()) queue.processTick();
    }, 1);

    world.afterEvents.playerLeave.subscribe(({ playerId }: PlayerLeaveAfterEvent): void => {
      PanelQueue.queues.delete(playerId);
    });

    world.afterEvents.playerSpawn.subscribe(({ player }: PlayerSpawnAfterEvent): void => {
      PanelQueue.queues.get(player.id)?.resendAll();
    });
  }

  /** Adds or updates a message. Returns null if the value is unchanged. */
  public enqueue(
    prefix: string,
    value: PanelValue,
    priority: PriorityLevel = Priority.NORMAL,
    options?: PanelMessageOptions
  ): PanelMessage | null {
    return this.upsert(prefix, value, priority, options, options?.persist ?? true);
  }

  /** Adds or updates a low-priority persistent message. */
  public enqueueBackground(prefix: string, value: PanelValue, options?: BackgroundOptions): void {
    this.upsert(prefix, value, Priority.LOW, options, true);
  }

  /** Removes a background/persistent message by prefix. */
  public removeBackground(prefix: string): void {
    this.channels.delete(prefix);
  }

  /** Alias of removeBackground. */
  public remove(prefix: string): void {
    this.channels.delete(prefix);
  }

  /** Number of messages waiting to be sent. */
  public get pendingCount(): number {
    let count = 0;
    for (const channel of this.channels.values()) if (channel.dirty) count++;
    return count;
  }

  /** Forces a prefix to be sent again. */
  public invalidate(prefix: string): void {
    const channel = this.channels.get(prefix);
    if (!channel) return;
    channel.sentSignature = undefined;
    channel.dirty = true;
  }

  /** Discards every pending (not yet sent) message. */
  public clear(): void {
    for (const [prefix, channel] of this.channels) {
      if (!channel.dirty) continue;
      if (channel.sentSignature === undefined) this.channels.delete(prefix);
      else channel.dirty = false;
    }
  }

  /** Marks everything as not sent. */
  public resendAll(): void {
    for (const channel of this.channels.values()) {
      channel.sentSignature = undefined;
      channel.dirty = true;
    }
  }

  /** The pending message that will be sent next. */
  public peek(): PanelMessage | null {
    return this.nextDirty()?.message ?? null;
  }

  private upsert(
    prefix: string,
    value: PanelValue,
    priority: PriorityLevel,
    options: PanelMessageOptions | BackgroundOptions | undefined,
    persist: boolean
  ): PanelMessage | null {
    const message = new PanelMessage(prefix, value, priority, options);
    const signature = JSON.stringify([message.value, message.subtitle ?? null]);
    const expiresAt =
      options?.timeoutTicks !== undefined ? system.currentTick + options.timeoutTicks : undefined;

    const channel = this.channels.get(prefix);
    if (!channel) {
      this.channels.set(prefix, { message, signature, dirty: true, persist, expiresAt });
      return message;
    }

    channel.persist = persist;
    if (expiresAt !== undefined) channel.expiresAt = expiresAt;

    if (channel.signature === signature) return null;

    channel.message = message;
    channel.signature = signature;
    channel.dirty = signature !== channel.sentSignature;
    return channel.dirty ? message : null;
  }

  private nextDirty(): Channel | null {
    let best: Channel | null = null;
    for (const channel of this.channels.values()) {
      if (!channel.dirty) continue;
      if (
        best === null ||
        channel.message.priority > best.message.priority ||
        (channel.message.priority === best.message.priority &&
          channel.message.createdAt < best.message.createdAt)
      ) {
        best = channel;
      }
    }
    return best;
  }

  /** Central tick processor. */
  private processTick(): void {
    const now = system.currentTick;
    this.expire(now);

    if (now < this.holdUntil) return;

    const next = this.nextDirty();
    if (next) {
      this.send(next, now);
      return;
    }

    if (now - this.lastSendTick >= PanelQueue.backgroundInterval) this.rotate(now);
  }

  private expire(now: number): void {
    for (const [prefix, channel] of this.channels) {
      if (channel.expiresAt !== undefined && now >= channel.expiresAt) {
        this.channels.delete(prefix);
      }
    }
  }

  /** Re-sends the next persistent channel (round-robin). */
  private rotate(now: number): void {
    const persistent: Channel[] = [];
    for (const channel of this.channels.values()) if (channel.persist) persistent.push(channel);
    if (persistent.length === 0) return;

    if (this.rotationIndex >= persistent.length) this.rotationIndex = 0;
    const channel = persistent[this.rotationIndex];
    this.rotationIndex = (this.rotationIndex + 1) % persistent.length;

    this.send(channel, now);
  }

  /** Sends a channel through the title slot. */
  private send(channel: Channel, now: number): void {
    const { message, persist } = channel;
    const options = message.options;
    const timing = PanelQueue.defaultTiming;

    let stay = options?.stayDuration ?? timing.stayDuration ?? 10;
    // Persistent titles must outlive the gap until the next rotation, otherwise the HUD blinks.
    if (persist) stay = Math.max(stay, PanelQueue.backgroundInterval + PanelQueue.interval);

    const finalOptions: TitleDisplayOptions = {
      fadeInDuration: options?.fadeInDuration ?? timing.fadeInDuration ?? 0,
      fadeOutDuration: options?.fadeOutDuration ?? timing.fadeOutDuration ?? 0,
      stayDuration: stay,
      ...(message.subtitle !== undefined && { subtitle: message.subtitle }),
    };

    try {
      this.player.onScreenDisplay.setTitle(message.text, finalOptions);
    } catch {
      // Player not ready/invalid: keep it dirty and retry shortly.
      this.holdUntil = now + 10;
      return;
    }

    channel.dirty = false;
    channel.sentSignature = channel.signature;
    this.lastSendTick = now;

    const exclusive = (options as PanelMessageOptions | undefined)?.exclusive === true;
    this.holdUntil = now + (exclusive ? Math.max(PanelQueue.interval, stay) : PanelQueue.interval);
  }
}