import { world } from "@minecraft/server";
import { on } from "../core/events";
import { blockState, offset, VECTOR } from "../core/geometry";
import { dropView } from "../containers/merged";
import { store } from "../core/store";
import { State } from "../core/types";
import { sync } from "../core/visual";

/**
 * Connects two identical structures side by side and facing the same way
 * (double chest). The one with the lower coordinate (west/north) is the
 * primary: it owns the entity and the merged slot order comes first from it.
 * Both must be closed to connect. A chest that was pushed by a piston (solo) stays a
 * normal chest and never connects, nor does anything connect to it.
 */
export function tryConnect(id: string): void {
  const r = store.get(id);
  if (!r || r.link || r.solo || !r.cfg.connect || r.state !== State.Closed) return;
  const dim = world.getDimension(r.dim);
  const base = r.parts[0]!;
  const block = dim.getBlock(base);
  if (!block) return;

  const facing = blockState(block, "minecraft:cardinal_direction");
  const sides = facing === "east" || facing === "west"
    ? ["north", "south"] as const
    : ["east", "west"] as const;

  for (const side of sides) {
    const otherId = store.idAt(r.dim, offset(base, VECTOR[side], 1));
    const other = otherId ? store.get(otherId) : undefined;
    if (!otherId || !other || otherId === id) continue;
    if (other.link || other.solo || !other.cfg.connect || other.type !== r.type || other.state !== State.Closed) continue;
    const otherBlock = dim.getBlock(other.parts[0]!);
    if (!otherBlock || blockState(otherBlock, "minecraft:cardinal_direction") !== facing) continue;

    const primary = side === "east" || side === "south"; // the other one has the higher coordinate
    r.link = { role: primary ? "primary" : "secondary", other: otherId };
    other.link = { role: primary ? "secondary" : "primary", other: id };
    store.save(id, r);
    store.save(otherId, other);
    // a titled single may have a cached screen with the old slot count
    dropView(id);
    dropView(otherId);
    sync(id, r);
    sync(otherId, other);
    return;
  }
}

export function startPairing(): void {
  // when one half is removed, the other becomes standalone (and may reconnect)
  on("removed", ({ id, record }) => {
    const partnerId = record.link?.other;
    const partner = partnerId ? store.get(partnerId) : undefined;
    if (!partnerId || !partner?.link || partner.link.other !== id) return;
    delete partner.link;
    store.save(partnerId, partner);
    sync(partnerId, partner);
    tryConnect(partnerId);
  });
}
