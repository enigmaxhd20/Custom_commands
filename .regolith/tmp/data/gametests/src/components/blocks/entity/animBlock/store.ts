import { world, type Vector3 } from "@minecraft/server";
import { keyOf } from "./geometry";
import type { BlockRecord } from "./types";

const PREFIX = "bs:ab:";

/** Persistent registry of structures (survives world reloads). */
class Store {
  private records = new Map<string, BlockRecord>();
  private index = new Map<string, string>();
  /** uid > record id (the uid is carried by the block entity and the visual entity). */
  private uids = new Map<string, string>();
  private loaded = false;

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    for (const id of world.getDynamicPropertyIds()) {
      if (!id.startsWith(PREFIX)) continue;
      try {
        const r = JSON.parse(world.getDynamicProperty(id) as string) as BlockRecord;
        this.addToIndex(id.slice(PREFIX.length), r);
      } catch {
        console.warn(`[animBlock] invalid record ignored: ${id}`);
      }
    }
  }

  private addToIndex(id: string, r: BlockRecord): void {
    this.records.set(id, r);
    this.uids.set(r.uid ?? id, id);
    for (const p of r.parts) this.index.set(keyOf(r.dim, p), id);
  }

  idAt(dim: string, p: Vector3): string | undefined {
    this.load();
    return this.index.get(keyOf(dim, p));
  }

  idByUid(uid: string): string | undefined {
    this.load();
    return this.uids.get(uid);
  }

  get(id: string): BlockRecord | undefined {
    this.load();
    return this.records.get(id);
  }

  save(id: string, r: BlockRecord): void {
    this.load();
    this.addToIndex(id, r);
    world.setDynamicProperty(PREFIX + id, JSON.stringify(r));
  }

  delete(id: string): void {
    const r = this.get(id);
    if (!r) return;
    for (const p of r.parts) this.index.delete(keyOf(r.dim, p));
    this.uids.delete(r.uid ?? id);
    this.records.delete(id);
    world.setDynamicProperty(PREFIX + id, undefined);
  }

  /** Live view without copying, for the per-tick loops. */
  entries(): IterableIterator<[string, BlockRecord]> {
    this.load();
    return this.records.entries();
  }

  all(): [string, BlockRecord][] {
    this.load();
    return [...this.records];
  }
}

export const store = new Store();
