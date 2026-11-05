import { Player, system } from '@minecraft/server';

import { InventoryMirror } from '../InventoryMirror';
import { LookResolution } from '../look/LookPipeline';
import { LookAtObjectTypeEnum as LookAtObjectType } from '../../types/LookAtObjectTypeEnum';
import { WailaSettingsValues, shouldDisplayFeature } from '../Settings';
import { hud } from '../../../../../class/title/hud_screen/hud_title';
import { UiBuilder } from './UiBuilder';
import WailaLogger from '../../utils/Logger';

interface IconState {
  requests: LookResolution['iconRequests'];
  mirror: boolean;
  /** Identifica quais ícones o alvo precisa (slot + item + quantidade). Texto do título não entra. */
  key: string;
}

/** Ticks que o ícone fica no slot. O título sai no tick seguinte ao apply; a margem cobre o cliente. */
const RESTORE_TICKS = 3;

/**
 * true  = reaproveita os ícones guardados quando só o título muda ou no reenvio.
 * false = comportamento antigo: refaz o apply() completo sempre.
 * Serve para isolar problemas: se com false o ícone aparece certo, o defeito está no reaproveitamento.
 */
const REUSE_ICONS = true;

/**
 * true  = o ícone principal (slot 17) fica no slot enquanto o alvo estiver na mira. Qualquer título
 *         que chegar já encontra o ícone: zero atraso de reenvio. Ele só sai quando o alvo some,
 *         o jogador pausa (inventário/UI), sai ou morre.
 * false = o ícone sai do slot depois de RESTORE_TICKS (comportamento antigo).
 * Alvos com inventário de container (espelho dos slots 9-26) sempre usam o ciclo curto, porque
 * esvaziar esses slots por muito tempo arriscaria itens que o jogador pegasse nesse intervalo.
 */
const KEEP_PRIMARY_ICON_MOUNTED = true;

//#region UI Controller
export class UiController {
  private readonly log = WailaLogger.get('UIController');
  private readonly lastIcons = new Map<string, IconState>();
  private readonly restoreTimers = new Map<string, number>();
  /** Jogadores cujo ícone está no slot agora (entre o apply e o restore). */
  private readonly mirrored = new Set<string>();
  /** Jogadores cujo ícone foi tirado para liberar o último slot e deve voltar depois. */
  private readonly releasedForRoom = new Set<string>();
  /** Pergunta ao PauseManager se o jogador está pausado. Pausado = nenhum ícone é enviado. */
  private pauseGate: (player: Player) => boolean = () => false;

  constructor() {
    // O cliente lê o item do slot quando recria o controle do waila, ou seja, quando o título chega.
    // Se um título sair (ex.: troca de bioma) com o slot já restaurado, o ícone sumiria.
    hud.onSent((player) => this.onTitleSent(player));
  }

  public setPauseGate(gate: (player: Player) => boolean): void {
    this.pauseGate = gate;
  }

  /**
   * Chamado a cada pulso. O ícone pode ocupar o último slot livre do jogador. Isso só atrapalha
   * quando há item no chão por perto para coletar: nesse caso o slot é devolvido, e o ícone volta
   * assim que não houver mais item por perto.
   */
  public releaseIfInventoryFull(player: Player): void {
    const id = player.id;

    if (this.releasedForRoom.has(id)) {
      if (InventoryMirror.isItemNearby(player)) return;
      this.releasedForRoom.delete(id);
      const last = this.lastIcons.get(id);
      if (last && last.requests.length > 0) {
        this.log.debug('item coletado: ícone remontado');
        // apply() completo: o alvo pode ter mudado enquanto o ícone estava liberado.
        this.applyIcons(player, last, false);
        hud.refresh(player);
      }
      return;
    }

    if (!this.mirrored.has(id)) return;
    if (!InventoryMirror.isBlockingLastSlot(player)) return;

    this.log.debug('item por perto e último slot ocupado: ícone removido para liberar a coleta');
    this.cancelRestore(id);
    this.mirrored.delete(id);
    this.releasedForRoom.add(id);
    try {
      InventoryMirror.restore(player);
    } catch (error) {
      this.log.warn(`Failed releasing icon slot: ${error}`);
    }
  }

  public present(
    player: Player,
    resolution: LookResolution,
    settings: WailaSettingsValues,
  ): void {
    if (this.pauseGate(player)) return;

    const shouldDisplayInventory =
      resolution.metadata.type === LookAtObjectType.TILE &&
      shouldDisplayFeature(
        settings.containerInventoryVisibility,
        player.isSneaking,
      );
    const mirror =
      shouldDisplayInventory &&
      resolution.iconRequests.some(
        (r) => r.slot >= 9 && r.slot <= 35 && r.slot !== 17,
      );

    const key = UiController.iconKey(resolution.iconRequests, mirror);
    const previous = this.lastIcons.get(player.id);
    const icons: IconState = { requests: resolution.iconRequests, mirror, key };
    this.lastIcons.set(player.id, icons);

    if (this.releasedForRoom.has(player.id)) {
      // Ícone liberado para o jogador coletar item: só o título é enviado. O ícone volta depois.
      this.log.debug('ícone liberado para coleta: título enviado sem reinjetar');
    } else if (REUSE_ICONS && previous?.key === key && previous.requests.length > 0) {
      // Só o texto mudou (vida, efeito, sneaking...): o ícone é o mesmo, não há o que refazer.
      // `mirrored` só vale se os slots realmente têm o ícone agora (fonte da verdade: InventoryMirror).
      if (this.mirrored.has(player.id) && InventoryMirror.isMounted(player)) {
        // Ainda está no slot: não reinjeta. No ciclo curto só estende a janela até o título chegar.
        this.log.debug('ícone igual e ainda no slot: mantido');
        if (this.isPersistent(icons)) this.cancelRestore(player.id);
        else this.scheduleRestore(player);
      } else {
        // Já foi restaurado: reenvia o ícone guardado em memória.
        this.applyIcons(player, icons, true);
      }
    } else {
      // 1) alvo novo: os ícones são preparados e guardados em memória, e entram no slot agora (tick N)
      this.applyIcons(player, icons, false);
    }

    const { title, subtitle } = UiBuilder.build(
      player,
      resolution.metadata,
      settings,
      resolution.extendedInfoActive,
    );

    // 2) o título sai no tick seguinte (N+1), com o ícone já no slot
    hud.setTail(player, title, subtitle);
    this.log.debug(title, subtitle);
  }

  public clear(player: Player): void {
    hud.clearTail(player);
    this.cancelRestore(player.id);
    this.lastIcons.delete(player.id);
    this.mirrored.delete(player.id);
    this.releasedForRoom.delete(player.id);
    InventoryMirror.restore(player);
    // Alvo perdido: os ícones guardados não servem mais.
    InventoryMirror.forget(player);
  }

  /**
   * Chamado logo depois de qualquer envio do título. Se o ícone ainda está no slot, não faz nada:
   * o cliente lê o item junto com o título. Se já foi restaurado, reenvia o ícone guardado em memória
   * (sem clonar nem preparar de novo) e reenvia o título no tick seguinte, para o controle ser
   * recriado com o item no slot.
   */
  private onTitleSent(player: Player): void {
    if (!player.isValid) return;
    if (this.pauseGate(player)) return;
    if (this.releasedForRoom.has(player.id)) return;
    if (this.mirrored.has(player.id) && InventoryMirror.isMounted(player)) return;

    const last = this.lastIcons.get(player.id);
    if (!last || last.requests.length === 0) return;

    this.applyIcons(player, last, true);
    hud.refresh(player);
  }

  /**
   * @param reuse true = reenvio: usa os ícones já guardados pelo InventoryMirror.
   *              Se não houver sessão guardada, cai no apply() normal.
   */
  private applyIcons(player: Player, icons: IconState, reuse: boolean): void {
    this.log.debug(
      `icons${reuse ? ' (reenvio)' : ''}: ${icons.requests.map((r) => `${r.slot}=${r.item?.typeId ?? 'vazio'}`).join(', ') || 'nenhum'}`,
    );
    try {
      const reused = REUSE_ICONS && reuse && InventoryMirror.reapply(player);
      if (!reused) InventoryMirror.apply(player, icons.requests, icons.mirror);
      this.mirrored.add(player.id);
    } catch (error) {
      this.log.warn(`Failed applying inventory mirror: ${error}`);
    }
    if (this.isPersistent(icons)) this.cancelRestore(player.id);
    else this.scheduleRestore(player);
  }

  /** Só o ícone principal fica montado direto; alvo com espelho de container usa o ciclo curto. */
  private isPersistent(icons: IconState): boolean {
    return KEEP_PRIMARY_ICON_MOUNTED && !icons.mirror;
  }

  private scheduleRestore(player: Player): void {
    this.cancelRestore(player.id);
    const handle = system.runTimeout(() => {
      this.restoreTimers.delete(player.id);
      this.mirrored.delete(player.id);
      try {
        if (player.isValid) InventoryMirror.restore(player);
      } catch (error) {
        this.log.warn(`Failed restoring inventory mirror: ${error}`);
      }
    }, RESTORE_TICKS);
    this.restoreTimers.set(player.id, handle);
  }

  private static iconKey(
    requests: LookResolution['iconRequests'],
    mirror: boolean,
  ): string {
    const parts = requests.map(
      (r) => `${r.slot}:${r.item?.typeId ?? ''}:${r.item?.amount ?? 0}`,
    );
    return `${mirror ? 1 : 0}|${parts.join(',')}`;
  }

  private cancelRestore(playerId: string): void {
    const handle = this.restoreTimers.get(playerId);
    if (handle === undefined) return;
    system.clearRun(handle);
    this.restoreTimers.delete(playerId);
  }
}
