import {
  world,
  system,
  Player,
  PlayerLeaveAfterEvent,
  PlayerSpawnAfterEvent,
  TitleDisplayOptions,
} from "@minecraft/server";

/** Value that can be displayed on a panel. */
export type PanelValue = string | number;

/**
 * Priority levels. Higher number = sent first.
 */
export enum Priority {
  LOW = 0,
  NORMAL = 1,
  HIGH = 2,
  CRITICAL = 3,
}

/** Accepts the enum or any custom number. */
export type PriorityLevel = Priority | number;

/**
 * A single message that will be sent to the HUD through the title channel.
 */
export class PanelMessage {
  public readonly prefix: string;
  public readonly createdAt: number;
  public value: string;
  public priority: PriorityLevel;

  constructor(
    prefix: string,
    value: PanelValue,
    priority: PriorityLevel = Priority.NORMAL
  ) {
    this.prefix = prefix;
    this.value = String(value);
    this.priority = priority;
    this.createdAt = system.currentTick;
  }

  /** Final text sent to the UI (prefix + value). */
  public get text(): string {
    return `${this.prefix}${this.value}`;
  }
}

/**
 * Per-player queue with normal priority queue and background low-priority rotation.
 */
export class PanelQueue {
  private static readonly queues: Map<string, PanelQueue> = new Map();
  private static started: boolean = false;

  private static readonly titleOptions: TitleDisplayOptions = {
    fadeInDuration: 0,
    stayDuration: 2,
    fadeOutDuration: 0,
  };

  /** Ticks between each send (3 ticks for standard queue). */
  public static interval: number = 3;

  /** Interval in ticks for rotating background low-priority messages (20 ticks = 1 second). */
  public static backgroundInterval: number = 20;

  private readonly pending: Map<string, PanelMessage> = new Map();
  private readonly sent: Map<string, PanelMessage> = new Map();

  /** Storage for background rotating low-priority messages (prefix -> value) */
  private readonly backgroundMessages: Map<string, string> = new Map();
  private backgroundKeysArray: string[] = [];
  private backgroundIndex: number = 0;
  private ticksSinceLastBackground: number = 0;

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
      for (const player of world.getAllPlayers()) {
        PanelQueue.queues.get(player.id)?.processTick();
      }
    }, 1); // Roda a cada tick para gerenciar o tempo do background com precisão

    world.afterEvents.playerLeave.subscribe(
      ({ playerId }: PlayerLeaveAfterEvent): void => {
        PanelQueue.queues.delete(playerId);
      }
    );

    world.afterEvents.playerSpawn.subscribe(
      ({ player, initialSpawn }: PlayerSpawnAfterEvent): void => {
        if (initialSpawn) PanelQueue.for(player).resendAll();
      }
    );
  }

  /**
   * Adds a standard message to the queue.
   */
  public enqueue(
    prefix: string,
    value: PanelValue,
    priority: PriorityLevel = Priority.NORMAL
  ): PanelMessage | null {
    // Se for baixa prioridade e o usuário quiser usar o sistema de fundo rotativo,
    // você pode usar o método específico enqueueBackground, mas mantemos compatibilidade aqui.
    const last: PanelMessage | undefined = this.sent.get(prefix);
    if (last && last.value === String(value)) {
      this.pending.delete(prefix);
      return null;
    }

    const message: PanelMessage = new PanelMessage(prefix, value, priority);
    this.pending.set(prefix, message);
    return message;
  }

  /**
   * Adiciona ou atualiza um título de longa duração e baixa prioridade que faz rotação a cada 1 segundo.
   * Exemplo: queue.enqueueBackground("bs:waila,", "titulo_antigo");
   * Se chamado novamente com o mesmo prefixo, substitui automaticamente por "titulo_novo".
   */
  public enqueueBackground(prefix: string, value: PanelValue): void {
    const stringValue = String(value);
    const exists = this.backgroundMessages.has(prefix);
    
    this.backgroundMessages.set(prefix, stringValue);
    
    if (!exists) {
      this.backgroundKeysArray = Array.from(this.backgroundMessages.keys());
    }
  }

  /** Remove um título de fundo pelo prefixo. */
  public removeBackground(prefix: string): void {
    this.backgroundMessages.delete(prefix);
    this.backgroundKeysArray = Array.from(this.backgroundMessages.keys());
    if (this.backgroundIndex >= this.backgroundKeysArray.length) {
      this.backgroundIndex = 0;
    }
  }

  /** Number of messages waiting to be sent. */
  public get pendingCount(): number {
    return this.pending.size;
  }

  /** Forces a prefix to be sent again. */
  public invalidate(prefix: string): void {
    this.sent.delete(prefix);
  }

  /** Discards every pending message. */
  public clear(): void {
    this.pending.clear();
  }

  /** Marks everything as not sent. */
  public resendAll(): void {
    for (const message of this.sent.values()) {
      this.pending.set(message.prefix, message);
    }
    this.sent.clear();
  }

  /** The pending message that will be sent next. */
  public peek(): PanelMessage | null {
    let best: PanelMessage | null = null;
    for (const message of this.pending.values()) {
      if (
        best === null ||
        message.priority > best.priority ||
        (message.priority === best.priority && message.createdAt < best.createdAt)
      ) {
        best = message;
      }
    }
    return best;
  }

  /** Processamento central executado a cada tick. */
  private processTick(): void {
    // 1. Se houver mensagens pendentes de prioridade normal/alta, elas têm preferência absoluta
    const pendingMsg = this.peek();
    if (pendingMsg !== null) {
      // Reseta o contador de fundo enquanto houver mensagens normais ativas
      this.ticksSinceLastBackground = 0;
      this.flushOne(pendingMsg);
      return;
    }

    // 2. Se não há mensagens normais pendentes, gerenciamos a rotação de fundo (baixa prioridade)
    if (this.backgroundMessages.size === 0) return;

    this.ticksSinceLastBackground++;
    if (this.ticksSinceLastBackground >= PanelQueue.backgroundInterval) {
      this.ticksSinceLastBackground = 0;
      this.rotateBackground();
    }
  }

  /** Envia a próxima mensagem da fila normal. */
  private flushOne(message: PanelMessage): void {
    this.pending.delete(message.prefix);
    this.sent.set(message.prefix, message);

    try {
      this.player.onScreenDisplay.setTitle(message.text, PanelQueue.titleOptions);
    } catch (error: unknown) {
      this.sent.delete(message.prefix);
      this.pending.set(message.prefix, message);
    }
  }

  /** Roda para o próximo título de fundo e o exibe. */
  private rotateBackground(): void {
    if (this.backgroundKeysArray.length === 0) return;

    if (this.backgroundIndex >= this.backgroundKeysArray.length) {
      this.backgroundIndex = 0;
    }

    const prefix = this.backgroundKeysArray[this.backgroundIndex];
    const value = this.backgroundMessages.get(prefix);

    this.backgroundIndex = (this.backgroundIndex + 1) % this.backgroundKeysArray.length;

    if (value !== undefined) {
      try {
        this.player.onScreenDisplay.setTitle(`${prefix}${value}`, PanelQueue.titleOptions);
      } catch (error) {
        // Ignora se o player desconectar
      }
    }
  }
}