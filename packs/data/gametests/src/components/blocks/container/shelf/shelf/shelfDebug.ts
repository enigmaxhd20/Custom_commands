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
import { parseDisplayTag } from './shelfGeometry';
import { ItemPose, applyPose, loadPose, savePose } from './shelfPose';
import { loadItem } from './shelfStorage';
import { registerShelfMenu } from './shelfMenu';

/** Debug output is OFF by default. Toggle it with /bs:shelfdebug. */
let debugEnabled = false;

export const isShelfDebug = (): boolean => debugEnabled;

export function debugLog(message: string): void {
  if (!debugEnabled) return;
  const text = `§b[shelf-debug]§r ${message}`;
  console.warn(text);
  world.sendMessage(text);
}

/** One-line description of a display entity: stored item (script storage), hand item, position, facing. */
export function describeDisplay(entity: Entity): string {
  let stored = 'no slot tag';
  try {
    const info = entity
      .getTags()
      .map(parseDisplayTag)
      .find((t) => t !== undefined);
    if (info) {
      const item = loadItem(entity.dimension, info.location, info.slot);
      stored = item ? `${item.typeId} x${item.amount}` : 'empty';
    }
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

  const prop = (name: string): string => {
    try {
      const v = entity.getProperty(name);
      return typeof v === 'number' ? String(Math.round(v * 100) / 100) : String(v);
    } catch {
      return '?';
    }
  };
  const dyn = (key: string): string => {
    try {
      return String(entity.getDynamicProperty(key) ?? '-');
    } catch {
      return '?';
    }
  };
  let copy = 'none';
  try {
    const c = entity.getComponent('minecraft:inventory')?.container?.getItem(0);
    copy = c ? `${c.typeId} x${c.amount}` : 'empty';
  } catch {
    copy = 'no inventory';
  }
  const shown =
    `copy=${copy} ` +
    `item=${dyn('bs:item_id')} rule=${dyn('bs:rule')} ` +
    `yaw=${prop('bs:yaw')} slot=${prop('bs:slot')} spacing=${prop('bs:spacing')} ` +
    `base=(y ${prop('bs:base_y')}, z ${prop('bs:base_z')}) ` +
    `rot=(${prop('bs:rot_x')}, ${prop('bs:rot_y')}, ${prop('bs:rot_z')}) scale=${prop('bs:item_scale')} ` +
    `pos=(${prop('bs:pos_x')}, ${prop('bs:pos_y')}, ${prop('bs:pos_z')})`;

  const { x, y, z } = entity.location;
  return (
    `id=${entity.id} pos=${x.toFixed(2)},${y.toFixed(2)},${z.toFixed(2)} ` +
    `stored=${stored} mainhand=${hand} facing=${String(facing)} ${shown}`
  );
}

const DIMENSIONS = ['overworld', 'nether', 'the_end'];

/**
 * Registers the debug commands. Call inside system.beforeEvents.startup:
 *   /bs:shelfdebug [true|false]  toggles (or sets) debug output
 *   /bs:shelfinspect             prints every display entity within 6 blocks
 *   /bs:shelfpose rx ry rz [scale] [px] [py] [pz]
 *                                adjusts the item pose live on every loaded display
 *                                (rotation in degrees, offset in pixels); saved in the world
 */
export function registerShelfCommands(registry: CustomCommandRegistry): void {
  registerShelfMenu(registry);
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
      name: 'bs:shelfpose',
      description:
        'Adjust the pose of the shelf items live (rotation in degrees, offset in pixels).',
      permissionLevel: CommandPermissionLevel.GameDirectors,
      mandatoryParameters: [
        { type: CustomCommandParamType.Float, name: 'rotX' },
        { type: CustomCommandParamType.Float, name: 'rotY' },
        { type: CustomCommandParamType.Float, name: 'rotZ' },
      ],
      optionalParameters: [
        { type: CustomCommandParamType.Float, name: 'scale' },
        { type: CustomCommandParamType.Float, name: 'posX' },
        { type: CustomCommandParamType.Float, name: 'posY' },
        { type: CustomCommandParamType.Float, name: 'posZ' },
      ],
    },
    (
      _origin: CustomCommandOrigin,
      rx: number,
      ry: number,
      rz: number,
      scale?: number,
      px?: number,
      py?: number,
      pz?: number,
    ) => {
      system.run(() => {
        const cur = loadPose();
        const adj = { ...cur.block, rx, ry, rz, scale: scale ?? cur.block.scale, px: px ?? cur.block.px, py: py ?? cur.block.py, pz: pz ?? cur.block.pz };
        const pose: ItemPose = { ...cur, block: { ...adj } };
        savePose(pose);

        let count = 0;
        for (const id of DIMENSIONS) {
          for (const entity of world
            .getDimension(id)
            .getEntities({ type: DISPLAY_ID })) {
            applyPose(entity, pose);
            count++;
          }
        }
        world.sendMessage(
          `§b[shelf-pose]§r rot=${adj.rx},${adj.ry},${adj.rz} scale=${adj.scale} pos=${adj.px},${adj.py},${adj.pz} (${count} items)`,
        );
      });
      return { status: CustomCommandStatus.Success, message: 'Applying pose...' };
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
