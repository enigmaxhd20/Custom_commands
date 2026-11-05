/**
 *
 * @author
 * r4isen1920
 * https://mcpedl.com/user/r4isen1920
 *
 * @license
 * MIT License
 *
 */

import {
  Block,
  BlockComponentTypes,
  Entity,
  EntityComponentTypes,
  Player,
  system,
  world,
} from "@minecraft/server";
import { Vec3 } from "@bedrock-oss/bedrock-boost";

import pauseBlocks from "../datasets/guiPauseBlocks.json";
import { InventoryMirror } from "./InventoryMirror";
import AfterWorldLoad from "../utils/Init";
import { getMainHandContext } from "../utils/PlayerEquipment";
import WailaLogger from "../utils/Logger";



//#region Globals
/**
 * Propriedade usada por versões anteriores para guardar a pausa no jogador.
 * O estado agora vive só em memória; a propriedade é apagada apenas para não sobrar lixo.
 */
const LEGACY_PROPERTY_PAUSED = "r4isen1920_waila:paused";
/** Distância (em blocos) que o jogador precisa andar para a WAILA voltar. */
const RESUME_MOVE_DISTANCE = 2;
/** Rotação (em graus) que o jogador precisa girar para a WAILA voltar. */
const RESUME_ROTATION_DEGREES = 10;
/** Intervalo (em ticks) da checagem de retomada. */
const RESUME_CHECK_TICKS = 5;
/** Trechos de typeId de entidades que abrem interface ao interagir, mesmo sem componente de inventário. */
const ENTITY_UI_HINTS = ["villager", "wandering_trader", "npc"];


//#region PauseManager
export class PauseManager {
  private readonly log = WailaLogger.get("PauseManager");
  /** Jogadores pausados -> intervalo que vigia a retomada. */
  private readonly paused: Map<string, IntervalHandle> = new Map();
  private enabled: boolean = true;

  constructor(private readonly clearUi: ClearUiHandler) {}

  public initialize(): void {
    world.afterEvents.playerInteractWithBlock.subscribe(({ player, block }) => {
      if (!this.enabled || !block) return;
      if (this.blockOpensUi(player, block)) {
        this.pause(player);
      }
    });

    world.afterEvents.playerInteractWithEntity.subscribe(({ player, target }) => {
      if (!this.enabled || !target) return;
      if (this.entityOpensUi(target)) {
        this.pause(player);
      }
    });

    // Container aberto (baú, barril, funil, minecart/montaria com baú): pausa o jogador exato,
    // sem depender de adivinhar pelo bloco ou pela entidade.
    world.afterEvents.blockContainerOpened.subscribe(({ openSource }) => {
      this.pauseFromAccess(openSource?.entity);
    });
    world.afterEvents.entityContainerOpened.subscribe(({ openSource }) => {
      this.pauseFromAccess(openSource?.entity);
    });

    // Beta (@minecraft/server 2.13.0-beta): pegar item para o cursor significa inventário aberto.
    // Pausa na hora, em vez de esperar o próximo pulso.
    world.afterEvents.playerCursorItemGrab?.subscribe(({ player }) => {
      if (this.enabled) this.pause(player);
    });

    // beforeEvents roda em modo somente leitura: não dá para chamar clearUi (setItem /
    // setDynamicProperty) aqui. Só limpamos o estado em memória; o inventário é recuperado
    // quando o jogador entra de novo (ver recover()).
    world.beforeEvents.playerLeave.subscribe(({ player }) => {
      this.forget(player.id);
    });

    world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
      if (initialSpawn) {
        this.recover(player);
        return;
      }
      // Renasceu: resolve o que sobrou dos ícones antes de limpar o resto da UI.
      try {
        InventoryMirror.handleRespawn(player);
        this.clearUi(player);
      } catch (error) {
        this.log.warn(`Failed to handle respawn for ${player.name}: ${error}`);
      }
    });

    // Cobre reload de scripts com jogadores já no mundo.
    AfterWorldLoad(() => {
      for (const player of world.getAllPlayers()) {
        this.recover(player);
      }
    });
  }

  public checkPlayerInventoryOpen(player: Player): void {
    if (!this.enabled) return;

    if (this.hasCursorItem(player)) {
      this.pause(player);
    }
  }

  private pauseFromAccess(source: Entity | undefined): void {
    if (!this.enabled || !(source instanceof Player)) return;
    this.pause(source);
  }

  /** O jogador está segurando um item no cursor, ou seja, com o inventário aberto. */
  private hasCursorItem(player: Player): boolean {
    try {
      const cursor = player.getComponent(EntityComponentTypes.CursorInventory);
      return cursor?.item !== undefined;
    } catch {
      return false;
    }
  }

  /** Bloco da lista de interfaces, ou qualquer bloco com inventário (baú, barril, funil, etc.). */
  private blockOpensUi(player: Player, block: Block): boolean {
    if (pauseBlocks.includes(block.typeId)) return true;

    try {
      if (!block.getComponent(BlockComponentTypes.Inventory)) return false;
    } catch {
      return false;
    }

    // Agachado com item na mão coloca bloco em vez de abrir o container.
    const holdingItem = getMainHandContext(player).itemTypeId !== "__r4ui:none";
    return !(player.isSneaking && holdingItem);
  }

  /** Entidade que abre interface: montaria/minecart com inventário, aldeão, comerciante, NPC. */
  private entityOpensUi(entity: Entity): boolean {
    try {
      if (entity.typeId === "minecraft:player") return false;
      if (entity.getComponent(EntityComponentTypes.Inventory)) return true;
      return ENTITY_UI_HINTS.some((hint) => entity.typeId.includes(hint));
    } catch {
      return false;
    }
  }

  public isPaused(player: Player): boolean {
    return this.paused.has(player.id);
  }

  public enable(): void {
    this.enabled = true;
    this.log.info("PauseManager has been enabled.");
  }

  public disable(): void {
    this.enabled = false;
    // Solta todo mundo que estava pausado; sem isso ficariam pausados para sempre.
    for (const playerId of Array.from(this.paused.keys())) {
      this.forget(playerId);
    }
    this.log.info("PauseManager has been disabled.");
  }

  public toggle(): boolean {
    if (this.enabled) {
      this.disable();
    } else {
      this.enable();
    }
    return this.enabled;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  private pause(player: Player): void {
    if (this.isPaused(player)) return;

    this.clearUi(player);
    this.log.info(`Player ${player.name} opened a UI, pausing updates.`);

    const initialPosition = Vec3.from(player.location);
    const initialRotation = player.getRotation();

    const interval = system.runInterval(() => {
      if (!player.isValid) {
        this.forget(player.id);
        return;
      }

      const currentPos = Vec3.from(player.location);
      const currentRot = player.getRotation();

      const movedFar = initialPosition.distance(currentPos) > RESUME_MOVE_DISTANCE;
      const rotatedEnough =
        Math.hypot(
          PauseManager.angleDelta(currentRot.x, initialRotation.x),
          PauseManager.angleDelta(currentRot.y, initialRotation.y),
        ) > RESUME_ROTATION_DEGREES;
      if (!movedFar && !rotatedEnough) return;

      // Com item no cursor o inventário ainda está aberto: mexer o corpo não é sinal de que fechou.
      if (this.hasCursorItem(player)) return;

      this.log.info(`Player ${player.name} moved, resuming WAILA UI.`);
      this.forget(player.id);
      this.clearUi(player);
    }, RESUME_CHECK_TICKS);

    this.paused.set(player.id, interval);
  }

  /** Remove a pausa do jogador e para o vigia. Só mexe em memória, é seguro em qualquer contexto. */
  private forget(playerId: string): void {
    const handle = this.paused.get(playerId);
    if (handle === undefined) return;
    try {
      system.clearRun(handle);
    } catch (error) {
      this.log.warn(`Failed to clear resume watcher for player ${playerId}: ${error}`);
    }
    this.paused.delete(playerId);
  }

  /**
   * Limpa o que pode ter sobrado de uma sessão anterior (jogador saiu ou scripts recarregaram
   * com o ícone ainda no inventário). `clearUi` restaura os slots a partir do backup persistido.
   */
  private recover(player: Player): void {
    try {
      player.setDynamicProperty(LEGACY_PROPERTY_PAUSED, undefined);
      this.clearUi(player);
    } catch (error) {
      this.log.warn(`Failed to recover WAILA state for ${player.name}: ${error}`);
    }
  }

  /** Menor diferença entre dois ângulos em graus (trata a virada de -180 para 180). */
  private static angleDelta(a: number, b: number): number {
    const delta = Math.abs(a - b) % 360;
    return delta > 180 ? 360 - delta : delta;
  }
}



//#region Types
type ClearUiHandler = (player: Player) => void;

type IntervalHandle = number;
