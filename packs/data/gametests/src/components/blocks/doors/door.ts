import {
  system,
  type BlockCustomComponent,
  type BlockComponentPlayerInteractEvent,
  type CustomComponentParameters,
} from "@minecraft/server";

interface DoorToggleParams {
  block_state: string;
  enable_sound: string;
  disable_sound: string;
}

const BlockDoorToggleComponent: BlockCustomComponent = {
  onPlayerInteract(
    { block, dimension }: BlockComponentPlayerInteractEvent,
    { params }: CustomComponentParameters,
  ) {
    const config = params as unknown as DoorToggleParams;
    const stateName = String(config.block_state);

    const currentValue = Boolean(
      block.permutation.getState(stateName as never),
    );
    const toggledValue = !currentValue;

    const parts = block.getParts() ?? [block];
    for (const part of parts) {
      part.setPermutation(
        part.permutation.withState(stateName as never, toggledValue as never),
      );
    }

    const soundId = toggledValue ? config.enable_sound : config.disable_sound;
    dimension.playSound(soundId, block.center());
  },
};

system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
  blockComponentRegistry.registerCustomComponent(
    "bs:door_toggle",
    BlockDoorToggleComponent,
  );
});
