import { system, type Block } from '@minecraft/server';
import { isFullGlass } from './glass_registry';
import { refreshFullAround, refreshFullNeighbours } from './full_block';
import { refreshPaneAround } from './pane';
import { NeighbourProbe } from './util';

/**
 * A glass block of ANY kind was placed, or a non-glass block was placed next to glass.
 * Re-solves the block itself, same-type full glass around it, and every pane around it.
 * All lookups of one call share a single NeighbourProbe.
 */
export function refreshGlassAround(block: Block): void {
  const probe = new NeighbourProbe(block.dimension);
  if (isFullGlass(block.typeId)) refreshFullAround(block, probe);
  refreshPaneAround(block, probe); // solves the pane itself (if it is one) + all panes around it
}

/**
 * A block was removed from `block`'s position (it is air now); `removedTypeId` is what stood there.
 * Same-type full glass re-links, and every pane around re-evaluates what it connects to.
 */
export function refreshGlassAfterRemoval(
  block: Block,
  removedTypeId: string,
): void {
  const probe = new NeighbourProbe(block.dimension);
  if (isFullGlass(removedTypeId))
    refreshFullNeighbours(removedTypeId, block.location, probe);
  refreshPaneAround(block, probe);
}

/**
 * Registers the `bs:cglass_link` custom component.
 *
 * IMPORTANT: this component sits on BOTH full glass blocks and panes. It used to always run the
 * full-block solver, so placing a pane re-wrote data:a/b/c of every same-type pane around it with
 * full-block values (the "all panes change state when one is placed" bug). It now dispatches by kind.
 *
 * Break events are handled in main.ts through world.afterEvents.playerBreakBlock, which gives the
 * already-removed block plus its old permutation, so neighbours never see the stale block.
 */
export function registerGlassLink(): void {
  system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
    blockComponentRegistry.registerCustomComponent('bs:cglass_link', {
      onPlace({ block }) {
        refreshGlassAround(block);
      },
    });
  });
}
