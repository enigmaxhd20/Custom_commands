import { Player, system, type Dimension, type Vector3 } from "@minecraft/server";
import { isGlass, isPaneGlass } from "./glass_registry";
import { solveFull } from "./full_block";
import { solvePane } from "./pane";
import { NeighbourProbe } from "./util";

/**
 * /scriptevent bs:glass_refresh [radius]
 *
 * Block states are stored in the world, so panes placed with an older version of the scripts keep
 * their old data:a/b/c until something next to them changes. This re-solves every glass block in a
 * cube around the caller (default 16, max 48). It runs as a job, so large radii do not freeze the game.
 */
const DEFAULT_RADIUS = 16;
const MAX_RADIUS = 48;
const SCAN_SLICE = 2048; // positions scanned between yields when there is no glass around

function* refreshRegion(
  dimension: Dimension,
  center: Vector3,
  radius: number,
  onDone: (count: number) => void,
): Generator<void, void, void> {
  const probe = new NeighbourProbe(dimension); // block types never change during the job, so one cache
  const cx = Math.floor(center.x), cy = Math.floor(center.y), cz = Math.floor(center.z);
  const yMin = Math.max(cy - radius, dimension.heightRange.min);
  const yMax = Math.min(cy + radius, dimension.heightRange.max - 1);

  let scanned = 0;
  let solved = 0;
  for (let y = yMin; y <= yMax; y++) {
    for (let x = cx - radius; x <= cx + radius; x++) {
      for (let z = cz - radius; z <= cz + radius; z++) {
        if (++scanned % SCAN_SLICE === 0) yield;
        const id = probe.at(x, y, z);
        if (!isGlass(id)) continue;

        const block = dimension.getBlock({ x, y, z });
        if (!block) continue;
        if (isPaneGlass(id)) solvePane(block, probe);
        else solveFull(block, probe);
        solved++;
      }
    }
  }
  onDone(solved);
}

export function registerGlassRefreshCommand(): void {
  system.afterEvents.scriptEventReceive.subscribe(({ id, message, sourceEntity }) => {
    if (id !== "bs:glass_refresh" || !sourceEntity) return;

    const requested = Number.parseInt(message, 10);
    const radius = Math.min(MAX_RADIUS, Math.max(1, Number.isFinite(requested) ? requested : DEFAULT_RADIUS));
    const tell = (text: string): void => {
      if (sourceEntity instanceof Player) sourceEntity.sendMessage(text);
    };

    tell(`§7Atualizando vidros num raio de ${radius} blocos...`);
    system.runJob(refreshRegion(sourceEntity.dimension, sourceEntity.location, radius, (n) => tell(`§aPronto: ${n} vidros atualizados.`)));
  });
}
