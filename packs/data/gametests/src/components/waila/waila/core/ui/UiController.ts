import { Player, system } from '@minecraft/server';

import { InventoryMirror } from '../InventoryMirror';
import { LookResolution } from '../look/LookPipeline';
import { LookAtObjectTypeEnum as LookAtObjectType } from '../../types/LookAtObjectTypeEnum';
import { WailaSettingsValues, shouldDisplayFeature } from '../Settings';
import { hud } from '../../../../../class/title/hud_screen/hud_title';
import { UiBuilder } from './UiBuilder';
import WailaLogger from '../../utils/Logger';

//#region UI Controller
export class UiController {
  private readonly log = WailaLogger.get('UIController');

  public present(
    player: Player,
    resolution: LookResolution,
    settings: WailaSettingsValues,
  ): void {
    try {
      const shouldDisplayInventory =
        resolution.metadata.type === LookAtObjectType.TILE &&
        shouldDisplayFeature(
          settings.containerInventoryVisibility,
          player.isSneaking,
        );
      const shouldMirrorInventory =
        shouldDisplayInventory &&
        resolution.iconRequests.some(
          (request) =>
            request.slot >= 9 && request.slot <= 35 && request.slot !== 17,
        );

      InventoryMirror.apply(
        player,
        resolution.iconRequests,
        shouldMirrorInventory,
      );
    } catch (error) {
      this.log.warn(`Failed applying inventory mirror: ${error}`);
    }

    const { title, subtitle } = UiBuilder.build(
      player,
      resolution.metadata,
      settings,
      resolution.extendedInfoActive,
    );

    // Quem envia o título agora é o HudTitle (dono único). Ele entrega no tick seguinte,
    // como o system.run original, e mantém os outros campos do HUD intactos.
    hud.setTail(player, title, subtitle);
    this.log.debug(title, subtitle);

    system.runTimeout(() => {
      try {
        InventoryMirror.restore(player);
      } catch (error) {
        this.log.warn(`Failed restoring inventory mirror: ${error}`);
      }
    }, 2);
  }

  public clear(player: Player): void {
    // Antes: setTitle(" ") + "title @s reset". O reset apagava o quadro inteiro do HUD.
    // Agora só esvazia o waila (tail + subtítulo); a UI esconde o label quando o tail é vazio.
    hud.clearTail(player);

    InventoryMirror.restore(player);
  }
}
