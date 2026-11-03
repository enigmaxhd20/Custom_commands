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
}

/** Ticks que o ícone fica no slot. O título sai no tick seguinte ao apply; a margem cobre o cliente. */
const RESTORE_TICKS = 3;

//#region UI Controller
export class UiController {
  private readonly log = WailaLogger.get('UIController');
  private readonly lastIcons = new Map<string, IconState>();
  private readonly restoreTimers = new Map<string, number>();
  /** Jogadores cujo ícone está no slot agora (entre o apply e o restore). */
  private readonly mirrored = new Set<string>();

  constructor() {
    // O cliente lê o item do slot quando recria o controle do waila, ou seja, quando o título chega.
    // Se um título sair (ex.: troca de bioma) com o slot já restaurado, o ícone sumiria.
    hud.onSent((player) => this.onTitleSent(player));
  }

  public present(
    player: Player,
    resolution: LookResolution,
    settings: WailaSettingsValues,
  ): void {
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

    // 1) o ícone entra no slot agora (tick N)
    const icons: IconState = { requests: resolution.iconRequests, mirror };
    this.lastIcons.set(player.id, icons);
    this.applyIcons(player, icons);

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
    InventoryMirror.restore(player);
  }

  /**
   * Chamado logo depois de qualquer envio do título. Se o ícone ainda está no slot, não faz nada:
   * o cliente lê o item junto com o título. Se já foi restaurado, repõe o ícone e reenvia o título
   * no tick seguinte, para o controle ser recriado com o item no slot.
   */
  private onTitleSent(player: Player): void {
    if (!player.isValid) return;
    if (this.mirrored.has(player.id)) return;

    const last = this.lastIcons.get(player.id);
    if (!last || last.requests.length === 0) return;

    this.applyIcons(player, last);
    hud.refresh(player);
  }

  private applyIcons(player: Player, icons: IconState): void {
    this.log.debug(
      `icons: ${icons.requests.map((r) => `${r.slot}=${r.item?.typeId ?? 'vazio'}`).join(', ') || 'nenhum'}`,
    );
    try {
      InventoryMirror.apply(player, icons.requests, icons.mirror);
      this.mirrored.add(player.id);
    } catch (error) {
      this.log.warn(`Failed applying inventory mirror: ${error}`);
    }
    this.scheduleRestore(player);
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

  private cancelRestore(playerId: string): void {
    const handle = this.restoreTimers.get(playerId);
    if (handle === undefined) return;
    system.clearRun(handle);
    this.restoreTimers.delete(playerId);
  }
}
