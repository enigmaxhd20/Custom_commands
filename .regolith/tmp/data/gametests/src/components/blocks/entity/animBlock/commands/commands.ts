import { system } from "@minecraft/server";
import { controller } from "../core/controller";
import { store } from "../core/store";

/** /scriptevent bs:<open|close|toggle|lock|unlock|info> x y z */
export function registerCommands(): void {
  system.afterEvents.scriptEventReceive.subscribe(({ id: event, message, sourceEntity, sourceBlock }) => {
    if (!event.startsWith("bs:")) return;
    const dim = sourceEntity?.dimension ?? sourceBlock?.dimension;
    const [x, y, z] = message.trim().split(/\s+/).map(Number);
    if (!dim || ![x, y, z].every(Number.isInteger)) {
      console.warn("[animBlock] usage: /scriptevent bs:toggle x y z");
      return;
    }
    const id = store.idAt(dim.id, { x: x!, y: y!, z: z! });
    if (!id) return;
    switch (event.slice(3)) {
      case "open": controller.setOpen(id, true, "command"); break;
      case "close": controller.setOpen(id, false, "command"); break;
      case "toggle": controller.toggle(id, "command"); break;
      case "lock": controller.setLocked(id, true); break;
      case "unlock": controller.setLocked(id, false); break;
      case "info": console.warn(JSON.stringify(store.get(id))); break;
    }
  }, { namespaces: ["bs"] });
}
