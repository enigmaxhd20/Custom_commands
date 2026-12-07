import { system, world, type Entity } from "@minecraft/server";
import { registerCommands } from "./commands/commands";
import { startChunks } from "./mechanics/chunks";
import { startContainerWatcher } from "./containers/container";
import { registerComponent } from "./component";
import { startComparator } from "./containers/comparator";
import { controller } from "./core/controller";
import { startHoppers } from "./containers/hoppers";
import { startMerged } from "./containers/merged";
import { startPiston } from "./mechanics/piston";
import { startPairing } from "./mechanics/pairing";
import { startUnlink } from "./mechanics/ulink";
import { store } from "./core/store";
import { centerOf, entityKey, FAMILY, uidOf } from "./core/visual";

export { controller } from "./core/controller";
export { on } from "./core/events";
export { store } from "./core/store";
export * from "./core/types";

startChunks();
registerComponent();
startComparator();
registerCommands();
startContainerWatcher();
startPairing();
startUnlink();
startMerged();
startHoppers();
startPiston();
system.runInterval(() => controller.update(), 1);

// removes orphan and duplicated entities. The entity points to its structure by uid,
// not by position, so a structure has exactly one entity: any copy is removed (the one
// closest to the block stays), and so is the one of a hidden half of a connected pair.
system.runInterval(() => {
  const live = new Map(store.all().map(([id, r]) => [uidOf(id, r), r] as const));
  const kept = new Map<string, Entity>();
  const dist = (e: Entity, uid: string): number => {
    const c = centerOf(live.get(uid)!);
    const p = e.location;
    return Math.hypot(p.x - c.x, p.y - c.y, p.z - c.z);
  };
  for (const name of ["overworld", "nether", "the_end"]) {
    for (const e of world.getDimension(name).getEntities({ families: [FAMILY] })) {
      const uid = entityKey(e);
      if (!uid) continue;
      const r = live.get(uid);
      if (!r || r.link?.role === "secondary") {
        e.remove();
        continue;
      }
      const prev = kept.get(uid);
      if (!prev) {
        kept.set(uid, e);
      } else if (dist(e, uid) < dist(prev, uid)) {
        prev.remove();
        kept.set(uid, e);
      } else {
        e.remove();
      }
    }
  }
}, 10);
