import {
  Player,
  RawMessage,
  TicksPerSecond,
  TitleDisplayOptions,
  system,
} from '@minecraft/server';

import { UI } from '../../../../ui_queue/UI';
import { InventoryMirror } from '../InventoryMirror';
import { LookResolution } from '../look/LookPipeline';
import { LookAtObjectTypeEnum as LookAtObjectType } from '../../types/LookAtObjectTypeEnum';
import { WailaSettingsValues, shouldDisplayFeature } from '../Settings';
import { UiBuilder } from './UiBuilder';
import WailaLogger from '../../utils/Logger';
import { PanelQueue } from '../../../../../class/queue/queuque';

//#region UI Controller
export class UiController {
  /**
   * Identity of the WAILA title in the UI queue. present() and clear() share it,
   * so a new title (or the clearing ' ') always replaces the previous WAILA one,
   * even while it is suspended or waiting behind another title.
   */
  private static readonly TITLE_KEY = 'waila';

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

    this.scheduleTitleUpdate(player, title, {
      subtitle,
      fadeInDuration: 0,
      fadeOutDuration: 0,
      stayDuration: TicksPerSecond * 60,
    });

    system.runTimeout(() => {
      try {
        InventoryMirror.restore(player);
      } catch (error) {
        this.log.warn(`Failed restoring inventory mirror: ${error}`);
      }
    }, 2);
  }

  public clear(player: Player): void {
    const options: TitleDisplayOptions = {
      fadeInDuration: 0,
      fadeOutDuration: 0,
      stayDuration: 0,
    };

    this.scheduleTitleUpdate(player, ' ', options);

    system.run(() => {
      const queue = PanelQueue.for(player);
      queue.enqueueBackground('bs:waila', '');
    });

    InventoryMirror.restore(player);
  }

  private scheduleTitleUpdate(
    player: Player,
    title: RawMessage[] | string,
    options?: TitleDisplayOptions & {
      subtitle?: RawMessage[] | RawMessage | string;
    },
  ): void {
    const normalizedTitle: RawMessage | string = Array.isArray(title)
      ? ({ rawtext: title } as RawMessage)
      : title;

    const normalizedSubtitle = (() => {
      if (!options?.subtitle) return undefined;
      return Array.isArray(options.subtitle)
        ? ({ rawtext: options.subtitle } as RawMessage)
        : options.subtitle;
    })();

    const finalOptions: TitleDisplayOptions = {
      fadeInDuration: options?.fadeInDuration ?? 0,
      fadeOutDuration: options?.fadeOutDuration ?? 0,
      stayDuration: options?.stayDuration ?? 0,
      ...(normalizedSubtitle !== undefined && { subtitle: normalizedSubtitle }),
    };

    this.log.debug(normalizedTitle, normalizedSubtitle);

    system.run(() => {
      if (!player.isValid) return;
      // 'normal' mode: fast refresh. Same key = the latest WAILA title replaces the
      // previous one; unchanged text is not resent. finalOptions carries the
      // subtitle, so the title and the subtitle always go out together.
      UI.getUI(player).showTitle(normalizedTitle, {
        ...finalOptions,
        mode: 'normal',
        key: UiController.TITLE_KEY,
      });
    });
  }
}
