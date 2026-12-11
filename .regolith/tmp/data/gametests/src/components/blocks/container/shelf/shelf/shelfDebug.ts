import {
  CommandPermissionLevel,
  CustomCommandOrigin,
  CustomCommandParamType,
  CustomCommandRegistry,
  CustomCommandStatus,
  Entity,
  EquipmentSlot,
  Player,
  system,
  world,
} from '@minecraft/server';
import { DISPLAY_ID, FACING_PROPERTY } from './constants';

/** Debug output is OFF by default. Toggle it with /bs:shelfdebug. */
let debugEnabled = false;

export const isShelfDebug = (): boolean => debugEnabled;

export function debugLog(message: string): void {
  if (!debugEnabled) return;
  const text = `§b[shelf-debug]§r ${message}`;
  console.warn(text);
  world.sendMessage(text);
}

/** One-line description of a display entity: stored item, hand item, position, facing. */
export function describeDisplay(entity: Entity): string {
  let stored = 'no inventory component';
  try {
    const container = entity.getComponent('minecraft:inventory')?.container;
    if (container) stored = container.getItem(0)?.typeId ?? 'empty';
  } catch (e) {
    stored = `error: ${e}`;
  }

  let hand = 'no equippable component';
  try {
    const equip = entity.getComponent('minecraft:equippable');
    if (equip) {
      hand = equip.getEquipment(EquipmentSlot.Mainhand)?.typeId ?? 'empty';
    }
  } catch (e) {
    hand = `error: ${e}`;
  }

  let facing: unknown;
  try {
    facing = entity.getProperty(FACING_PROPERTY);
  } catch (e) {
    facing = `error: ${e}`;
  }

  const { x, y, z } = entity.location;
  return (
    `id=${entity.id} pos=${x.toFixed(2)},${y.toFixed(2)},${z.toFixed(2)} ` +
    `inventory=${stored} mainhand=${hand} facing=${String(facing)}`
  );
}

/**
 * Registers the debug commands. Call inside system.beforeEvents.startup:
 *   /bs:shelfdebug [true|false]  toggles (or sets) debug output
 *   /bs:shelfinspect             prints every display entity within 6 blocks
 */
export function registerShelfCommands(registry: CustomCommandRegistry): void {
  registry.registerCommand(
    {
      name: 'bs:shelfdebug',
      description: 'Toggle shelf debug output (disabled by default).',
      permissionLevel: CommandPermissionLevel.GameDirectors,
      optionalParameters: [
        { type: CustomCommandParamType.Boolean, name: 'enabled' },
      ],
    },
    (_origin: CustomCommandOrigin, enabled?: boolean) => {
      debugEnabled = enabled ?? !debugEnabled;
      return {
        status: CustomCommandStatus.Success,
        message: `Shelf debug ${debugEnabled ? 'enabled' : 'disabled'}.`,
      };
    },
  );

  registry.registerCommand(
    {
      name: 'bs:shelfinspect',
      description: 'Print the state of shelf display entities within 6 blocks.',
      permissionLevel: CommandPermissionLevel.GameDirectors,
    },
    (origin: CustomCommandOrigin) => {
      const source = origin.sourceEntity;
      if (!(source instanceof Player)) {
        return {
          status: CustomCommandStatus.Failure,
          message: 'Run this command as a player.',
        };
      }

      system.run(() => {
        const found = source.dimension.getEntities({
          type: DISPLAY_ID,
          location: source.location,
          maxDistance: 6,
        });
        if (found.length === 0) {
          source.sendMessage(
            `§b[shelf-debug]§r No ${DISPLAY_ID} within 6 blocks.`,
          );
          return;
        }
        for (const entity of found) {
          source.sendMessage(`§b[shelf-debug]§r ${describeDisplay(entity)}`);
        }
      });

      return { status: CustomCommandStatus.Success, message: 'Inspecting...' };
    },
  );
}
