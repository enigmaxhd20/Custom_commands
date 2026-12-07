import { system, world, type Block, type Dimension, type Player, type Vector3 } from "@minecraft/server";
import { controller } from "../core/controller";
import { on } from "../core/events";
import { hasView } from "./merged";
import { store } from "../core/store";
import { State } from "../core/types";

/** Block names (typeId) whose container events are tracked by the native API. */
export const CONTAINER_BLOCKS: string[] = ["bs:chest"];

/**
 * Closes "container" blocks when their native UI is closed.
 *
 * Preferred path: native blockContainerOpened / blockContainerClosed events,
 * filtered by block name (blockFilter.includeTypes). Fallback for versions
 * without them: movement/camera/distance heuristic.
 *
 * Heuristic path details:
 * The Script API has no event for that, so a player counts as "left the UI"
 * when they move, rotate the camera, walk away or disconnect. The movement
 * and camera inputs are blocked while a container UI is open.
 */
const INTERVAL = 1;
const GRACE_TICKS = 3; // the click itself may still move the camera
const MAX_DISTANCE = 8;
const MOVE_EPSILON = 0.05;
const ROTATION_EPSILON = 2;

interface Opener { since: number; pos: Vector3; yaw: number; pitch: number }

const watching = new Map<string, Map<string, Opener>>();

/** Native mode: number of players currently viewing each container. */
const viewers = new Map<string, number>();
let nativeEvents = false;

const snapshot = (player: Player): Pick<Opener, "pos" | "yaw" | "pitch"> => {
  const rot = player.getRotation();
  return { pos: player.location, yaw: rot.y, pitch: rot.x };
};

const yawDelta = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);

function moved(player: Player, o: Opener): boolean {
  const rot = player.getRotation();
  const p = player.location;
  return Math.hypot(p.x - o.pos.x, p.y - o.pos.y, p.z - o.pos.z) > MOVE_EPSILON
    || yawDelta(rot.y, o.yaw) > ROTATION_EPSILON
    || Math.abs(rot.x - o.pitch) > ROTATION_EPSILON;
}

/** Registers a player who just opened the container of structure `id`. */
export function track(id: string, player: Player): void {
  if (nativeEvents) return; // the native events do the tracking
  const openers = watching.get(id) ?? new Map<string, Opener>();
  openers.set(player.id, { since: system.currentTick, ...snapshot(player) });
  watching.set(id, openers);
}

function tick(): void {
  const now = system.currentTick;
  const players = new Map(world.getAllPlayers().map((p) => [p.id, p]));

  for (const [id, openers] of watching) {
    const r = store.get(id);
    if (!r || (r.state !== State.Open && r.state !== State.Opening)) {
      watching.delete(id);
      continue;
    }
    const c = r.parts[0]!;
    for (const [pid, o] of openers) {
      const player = players.get(pid);
      const gone = !player?.isValid
        || player.dimension.id !== r.dim
        || Math.hypot(player.location.x - c.x - 0.5, player.location.y - c.y, player.location.z - c.z - 0.5) > MAX_DISTANCE;
      if (gone || (now - o.since >= GRACE_TICKS && moved(player!, o))) {
        openers.delete(pid);
      } else if (now - o.since < GRACE_TICKS) {
        Object.assign(o, snapshot(player!));
      }
    }
    if (openers.size === 0) {
      watching.delete(id);
      controller.setOpen(id, false, "container");
    }
  }
}

/** Closes containers left open without a watcher (e.g. world reloaded). */
function sweep(): void {
  for (const [id, r] of store.all()) {
    if (r.link || hasView(id)) continue; // pairs and titled screens are handled by merged.ts
    const tracked = nativeEvents ? viewers.has(id) : watching.has(id);
    if (r.cfg.container && r.state === State.Open && !tracked) {
      controller.setOpen(id, false, "container");
    }
  }
}

/** Subscribes to the native container events when this API version has them. */
function subscribeNative(): boolean {
  const after = world.afterEvents as unknown as Record<string, any>;
  const opened = after.blockContainerOpened;
  const closed = after.blockContainerClosed;
  if (!opened?.subscribe || !closed?.subscribe) return false;
  const options = { blockFilter: { includeTypes: CONTAINER_BLOCKS } };

  const resolve = (dimId: string, location: Vector3): string | undefined => {
    const id = store.idAt(dimId, location);
    return id && store.get(id)?.cfg.container ? id : undefined;
  };

  opened.subscribe(({ block, dimension }: { block: Block; dimension: Dimension }) => {
    const id = resolve(dimension.id, block.location);
    if (!id) return;
    viewers.set(id, (viewers.get(id) ?? 0) + 1);
    controller.setOpen(id, true, "container");
  }, options);

  closed.subscribe(({ block, dimension }: { block: Block; dimension: Dimension }) => {
    const id = resolve(dimension.id, block.location);
    if (!id) return;
    const left = (viewers.get(id) ?? 1) - 1;
    if (left > 0) {
      viewers.set(id, left);
      return;
    }
    viewers.delete(id);
    controller.setOpen(id, false, "container");
  }, options);
  return true;
}

export function startContainerWatcher(): void {
  on("removed", ({ id }) => { watching.delete(id); viewers.delete(id); });
  on("closed", ({ id }) => { viewers.delete(id); });
  on("moved", ({ oldId }) => { watching.delete(oldId); viewers.delete(oldId); });
  nativeEvents = subscribeNative();
  if (!nativeEvents) system.runInterval(tick, INTERVAL);
  system.runInterval(sweep, 20);
}
