import {
  system,
  BlockPermutation,
  Direction,
  EquipmentSlot,
  GameMode,
  type Block,
  type BlockComponentPlayerInteractEvent,
  type CustomComponentParameters,
  type Player,
  type Vector3,
} from '@minecraft/server';

type Half = 'bottom' | 'top';

interface SlabMergeParams {
  double_slab: string;
}

function canMerge(half: Half, face: Direction, loc: Vector3): boolean {
  const side = face !== Direction.Up && face !== Direction.Down;
  if (half === 'bottom') return face === Direction.Up || (side && loc.y >= 0.5);
  return face === Direction.Down || (side && loc.y < 0.5);
}

function merge(
  block: Block,
  player: Player,
  doubleId: string,
  slot: ReturnType<typeof getMainhand>,
): void {
  block.setPermutation(BlockPermutation.resolve(doubleId));

  if (slot && player.getGameMode() !== GameMode.Creative) {
    const item = slot.getItem();
    if (item) {
      if (item.amount <= 1) slot.setItem(undefined);
      else {
        item.amount--;
        slot.setItem(item);
      }
    }
  }

  block.dimension.playSound('use.wood', block.center());
}

function getMainhand(player: Player) {
  return player
    .getComponent('minecraft:equippable')
    ?.getEquipmentSlot(EquipmentSlot.Mainhand);
}

export const SlabMergeComponent = {
  onPlayerInteract(
    ev: BlockComponentPlayerInteractEvent,
    args: CustomComponentParameters,
  ): void {
    const { block, player, face, faceLocation } = ev;
    if (!player || !faceLocation) return;

    const { double_slab } = args.params as SlabMergeParams;
    if (!double_slab) return;

    const slot = getMainhand(player);
    const held = slot?.getItem();
    if (!held || held.typeId !== block.typeId) return;

    const half = block.permutation.getState('minecraft:vertical_half') as
      | Half
      | undefined;
    if (!half || !canMerge(half, face, faceLocation)) return;

    merge(block, player, double_slab, slot);
  },
};

system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
  blockComponentRegistry.registerCustomComponent(
    'bs:slab_merge',
    SlabMergeComponent,
  );
});
