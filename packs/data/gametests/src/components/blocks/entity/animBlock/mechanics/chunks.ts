import { system, world, type Vector3 } from "@minecraft/server";

const LOAD_DELAY_TICKS = 1;
const readyAt = new Map<string, number>();

function chunkKey(dimensionId: string, x: number, z: number): string {
  return `${dimensionId}:${x},${z}`;
}

function keyAt(dimensionId: string, location: Vector3): string {
  return chunkKey(dimensionId, Math.floor(location.x / 16), Math.floor(location.z / 16));
}

export function startChunks(): void {
  world.afterEvents.chunkLoad.subscribe(({ dimension, chunkX, chunkZ }) => {
    readyAt.set(chunkKey(dimension.id, chunkX, chunkZ), system.currentTick + LOAD_DELAY_TICKS);
  });

  world.afterEvents.chunkUnload.subscribe(({ dimension, chunkX, chunkZ }) => {
    readyAt.delete(chunkKey(dimension.id, chunkX, chunkZ));
  });
}

export function chunkReady(dimensionId: string, location: Vector3): boolean {
  const dimension = world.getDimension(dimensionId);
  const key = keyAt(dimensionId, location);

  if (!dimension.isChunkLoaded(location)) {
    readyAt.delete(key);
    return false;
  }

  let readyTick = readyAt.get(key);
  if (readyTick === undefined) {
    readyTick = system.currentTick + LOAD_DELAY_TICKS;
    readyAt.set(key, readyTick);
  }

  return system.currentTick >= readyTick;
}
