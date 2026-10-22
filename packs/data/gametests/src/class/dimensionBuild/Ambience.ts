import { system, world } from "@minecraft/server";
import type { Dimension, Player } from "@minecraft/server";
import type { DimensionJson, FogJson, MusicJson, TimeJson } from "./types";
import { logError } from "./log";

// ===========================================================================
// Ambience: fog, music and TIME of day for the dimension (only it, via WorldClock).
// Everything comes from src/dimension/data/world/dimension.json, time.json and music.json.
// ===========================================================================

const LIGHTING_REFRESH_DELAYS = [2, 10, 40, 100, 200] as const;

interface WorldClockLike { name?: string; time: number; isPaused: boolean }

export function playerKey(player: Player): string {
  try { return (player as unknown as { id?: string }).id ?? player.name; } catch { return player.name; }
}

export class Ambience {
  private readonly fogged = new Set<string>();
  private readonly playing = new Set<string>();
  private readonly pending = new Set<string>();
  private readonly holding = new Set<string>();
  private legacyGlobalTime = false;

  /** Always a real string, whatever the JSON files contain (an API call with `undefined` throws InvalidArgumentError). */
  private readonly clockId: string;

  constructor(
    private readonly dimId: string,
    private readonly dim: DimensionJson,
    private readonly time: TimeJson,
    private readonly music: MusicJson,
    private readonly fog: FogJson,
  ) {
    this.clockId = typeof time?.clockId === "string" && time.clockId !== "" ? time.clockId : dimId;
  }

  /** False for a player entity that was removed (left the game / respawning): any call on it would throw InvalidEntityError. */
  private alive(player: Player): boolean {
    try {
      const v = (player as unknown as { isValid?: boolean | (() => boolean) }).isValid;
      return typeof v === "function" ? v.call(player) : v !== false;
    } catch { return false; }
  }

  isHere(player: Player): boolean {
    if (!this.alive(player)) return false;
    try { return player.dimension.id === this.dimId; } catch { return false; }
  }

  /** A player in the "entry hold" must not hear music yet. */
  setHolding(player: Player, on: boolean): void {
    const k = playerKey(player);
    if (on) this.holding.add(k); else this.holding.delete(k);
  }

  // ---- dimension clock ------------------------------------------------------

  /** Call inside system.beforeEvents.startup. */
  registerClock(event: unknown): void {
    if (!this.customTime || !this.time.useWorldClock) return;
    const reg = (event as { worldClockRegistry?: { registerClock(n: string, o?: unknown): void } }).worldClockRegistry;
    if (!reg) return;
    try {
      reg.registerClock(this.clockId, { timeMarkers: [{ name: this.dimId.split(":")[0] + ":midnight", time: 18000 }] });
    } catch {
      try { reg.registerClock(this.clockId); } catch {}
    }
  }

  /** This dimension's own clock; never returns minecraft:overworld / minecraft:the_end. */
  getClock(): WorldClockLike | undefined {
    if (!this.customTime || !this.time.useWorldClock) return undefined;
    const getters: Array<() => unknown> = [
      () => (world.getDimension(this.dimId) as unknown as { clock?: unknown }).clock,
      () => (world.getDimension(this.dimId) as unknown as { getClock?: () => unknown }).getClock?.(),
      () => (world as unknown as { getClock?: (n: string) => unknown }).getClock?.(this.clockId),
    ];
    for (const get of getters) {
      try {
        const clock = get() as WorldClockLike | undefined;
        if (!clock) continue;
        if (String(clock.name ?? "").startsWith("minecraft:")) continue;
        return clock;
      } catch {}
    }
    return undefined;
  }

  /** Command result check: a command that "ran" but did nothing (successCount 0) is a failure. */
  private succeeded(result: unknown): boolean {
    const n = (result as { successCount?: number } | undefined)?.successCount;
    return n === undefined || n > 0;
  }

  private lastNightTick = -1000;
  /** Last result of each effect, for /scriptevent <prefix>fx */
  readonly diag: { time: string; cycle: string; fog: string; biome: string } = { time: "never applied", cycle: "never applied", fog: "never applied", biome: "not used yet" };

  private prevTime: number | undefined;
  private prevCycle: boolean | undefined;
  private prevTick = 0;

  /** Remembers the Overworld time / day-cycle state before the first override. */
  private snapshotGlobal(): void {
    if (this.legacyGlobalTime) return;
    try {
      const w = world as unknown as { getTimeOfDay?: () => number; gameRules?: Record<string, unknown> };
      this.prevTime = typeof w.getTimeOfDay === "function" ? w.getTimeOfDay() : undefined;
      const cycle = w.gameRules?.doDayLightCycle;
      this.prevCycle = typeof cycle === "boolean" ? cycle : true;
      this.prevTick = system.currentTick;
    } catch {}
  }

  // ---- the dimension's own time of day ------------------------------------------

  private ownTime: number | undefined;
  private ownTick = 0;
  private ownActive = false;
  private ownSavedTick = 0;
  private lastGlobalSet = -1000;

  /** time.customTime (default true): false = the dimension uses the world's own time and nothing is overridden. */
  private get customTime(): boolean { return (this.time as { customTime?: boolean }).customTime !== false; }
  private get cycleOn(): boolean { return this.time.cycle?.enabled === true; }
  private get dayLength(): number { const v = this.time.cycle?.dayLengthTicks; return typeof v === "number" && v > 0 ? v : 24000; }
  private get persistKey(): string { const v = this.time.cycle?.persistKey; return typeof v === "string" && v !== "" ? v : this.dimId + ":own_time"; }

  /** Start time: saved value, else the forced `timeTicks`, else the Overworld's time of this moment (copied once). */
  private startTime(): number {
    try { const saved = world.getDynamicProperty(this.persistKey); if (typeof saved === "number" && Number.isFinite(saved)) return saved; } catch {}
    if (typeof this.time.timeTicks === "number") return this.time.timeTicks;
    try {
      const tod = (world as unknown as { getTimeOfDay?: () => number }).getTimeOfDay?.();
      if (typeof tod === "number" && Number.isFinite(tod)) return tod;
    } catch {}
    return 0;
  }

  /**
   * Call BEFORE the player leaves the Overworld: fixes the start time of the dimension from the Overworld's current
   * time (only the very first time; afterwards the saved own time is used).
   */
  prepareEntry(): void {
    if (!this.customTime) return;
    try {
      if (this.ownTime !== undefined) return;
      const start = this.startTime();
      this.ownTime = ((start % this.dayLength) + this.dayLength) % this.dayLength;
      this.saveOwn();
    } catch (err) { logError("prepare time", err); }
  }

  /** Current time of the dimension (cycle mode: its own running time, otherwise the fixed start time). */
  private currentTime(): number {
    if (this.ownTime === undefined) {
      const start = this.startTime();
      this.ownTime = ((start % this.dayLength) + this.dayLength) % this.dayLength;
    }
    if (!this.cycleOn) return this.ownTime;
    return this.ownTime;
  }

  /** Moves the dimension's own time forward (only while somebody is inside). */
  private advanceOwn(): void {
    const now = system.currentTick;
    if (!this.cycleOn) { this.ownTick = now; this.currentTime(); return; }
    const t = this.currentTime();
    if (this.ownActive) {
      const speed = typeof this.time.cycle?.speed === "number" ? this.time.cycle.speed : 1;
      this.ownTime = (t + Math.max(0, now - this.ownTick) * speed) % this.dayLength;
    }
    this.ownTick = now;
    this.ownActive = true;
    if (now - this.ownSavedTick >= 600) this.saveOwn();
  }

  private saveOwn(): void {
    this.ownSavedTick = system.currentTick;
    if (this.ownTime === undefined) return;
    try { world.setDynamicProperty(this.persistKey, Math.floor(this.ownTime)); } catch {}
  }

  /**
   * Applies the dimension's time. The custom dimension may share the Overworld clock, so the global time is driven too
   * (day cycle frozen while somebody is inside, Overworld time restored afterwards). The registered WorldClock is set
   * as well, in case this game version links it to the dimension.
   */
  applyNight(): boolean {
    this.lastNightTick = system.currentTick;
    if (!this.customTime) { this.diag.time = "world time (custom time off) ok"; this.diag.cycle = "world day cycle (custom time off) ok"; return true; }
    this.advanceOwn();
    const target = Math.floor(this.currentTime());
    let clockOk = false;
    const clock = this.getClock();
    if (clock) {
      try { clock.time = target; clock.isPaused = true; clockOk = true; } catch {}
    }
    if (!this.time.fallbackToGlobalTime) return clockOk;

    this.snapshotGlobal();
    const timeOk = this.setGlobalTime(target);
    this.lastGlobalSet = system.currentTick;
    const frozen = this.setDayCycle(false);
    if (frozen) this.legacyGlobalTime = true;
    return clockOk || (timeOk && frozen);
  }

  /** Time of day: scripting API first, command as a fallback. */
  private setGlobalTime(ticks: number): boolean {
    try {
      const w = world as unknown as { setTimeOfDay?: (t: number) => void };
      if (typeof w.setTimeOfDay === "function") { w.setTimeOfDay(ticks); this.diag.time = "setTimeOfDay ok"; return true; }
    } catch (err) { this.diag.time = `setTimeOfDay failed: ${String((err as Error)?.message ?? err)}`; }
    try {
      const d = world.getDimension(this.dimId);
      if (this.succeeded(d.runCommand(`time set ${ticks}`))) { this.diag.time = "time set (dimension) ok"; return true; }
    } catch (err) { this.diag.time = `time set (dimension) failed: ${String((err as Error)?.message ?? err)}`; }
    const ok = this.globalCommand(`time set ${ticks}`);
    this.diag.time = ok ? "time set (overworld) ok" : `${this.diag.time}; time set (overworld) failed`;
    return ok;
  }

  /** Day/night cycle: gameRules API first, command as a fallback. */
  private setDayCycle(running: boolean): boolean {
    try {
      const gr = (world as unknown as { gameRules?: Record<string, unknown> }).gameRules;
      if (gr && "doDayLightCycle" in gr) { gr.doDayLightCycle = running; this.diag.cycle = "gameRules ok"; return true; }
    } catch (err) { this.diag.cycle = `gameRules failed: ${String((err as Error)?.message ?? err)}`; }
    const ok = this.globalCommand(`gamerule dodaylightcycle ${running}`);
    this.diag.cycle = ok ? "gamerule command ok" : `${this.diag.cycle}; gamerule command failed`;
    return ok;
  }

  private ready = false;
  /**
   * Everything that touches a player (fog, music, time, lighting) waits until the world has loaded: the owner calls
   * this from the world-load event. Before that every player-related method does nothing.
   */
  setReady(): void { this.ready = true; }
  get isReady(): boolean { return this.ready; }

  /** Call from a loop while somebody is inside: advances the dimension's own time and keeps it applied. */
  keepNight(): void {
    if (!this.ready || !this.customTime || !this.anyoneHere()) return;
    try {
      if (!this.legacyGlobalTime && this.time.fallbackToGlobalTime && system.currentTick - this.lastNightTick >= 100) { this.applyNight(); return; }
      this.advanceOwn();
      const target = Math.floor(this.currentTime());
      const clock = this.getClock();
      if (clock) { try { clock.time = target; clock.isPaused = true; } catch {} }
      // the global time is pushed a few times per second (it is the only time the client sees when the clock is not linked)
      if (this.time.fallbackToGlobalTime && system.currentTick - this.lastGlobalSet >= 8) {
        this.lastGlobalSet = system.currentTick;
        this.setGlobalTime(target);
      }
    } catch (err) { logError("keep time", err); }
  }

  /** When the last player leaves: save the own time and give the Overworld its day cycle (and time) back. */
  clearNightIfEmpty(excludeKey?: string): boolean {
    if (!this.customTime) return !this.anyoneHere(excludeKey);
    if (this.anyoneHere(excludeKey)) return false;
    if (this.ownActive) { this.ownActive = false; this.saveOwn(); }
    if (!this.legacyGlobalTime) return true;
    const ok = this.setDayCycle(this.prevCycle ?? true);
    if (ok) {
      if (this.prevTime !== undefined) {
        const elapsed = this.prevCycle === false ? 0 : system.currentTick - this.prevTick;
        this.setGlobalTime((this.prevTime + elapsed) % 24000);
      }
      this.legacyGlobalTime = false;
      this.prevTime = undefined;
    }
    return ok;
  }

  anyoneHere(excludeKey?: string): boolean {
    for (const p of world.getPlayers()) {
      try {
        if (excludeKey !== undefined && playerKey(p) === excludeKey) continue;
        if (p.dimension.id === this.dimId) return true;
      } catch {}
    }
    return false;
  }

  private globalCommand(cmd: string): boolean {
    try { return this.succeeded(world.getDimension("minecraft:overworld").runCommand(cmd)); } catch {}
    try { return this.succeeded(world.getDimension("overworld").runCommand(cmd)); } catch { return false; }
  }

  private readonly pendingFx = new Set<string>();
  private statusShown = false;

  /**
   * Same scheme as the music: a "pending" mark plus timed attempts. Each attempt applies night + fog
   * (skipped while the player is held on the loading screen: the release schedules everything again),
   * and the mark is dropped once the fog was confirmed after the last early attempts.
   */
  refreshLighting(player: Player): void {
    if (!this.ready) return;
    const k = playerKey(player);
    this.pendingFx.add(k);
    LIGHTING_REFRESH_DELAYS.forEach((delay, i) => {
      system.runTimeout(() => {
        try {
          if (!this.pendingFx.has(k)) return;
          if (!this.isHere(player)) { this.pendingFx.delete(k); return; }
          if (this.holding.has(k)) return;
          this.applyNight();
          this.forceFog(player);
          const last = i === LIGHTING_REFRESH_DELAYS.length - 1;
          if (last) { this.pendingFx.delete(k); this.reportProblems(player); }
          else if (i >= 2 && this.diag.fog.startsWith("push ok")) { this.pendingFx.delete(k); this.reportProblems(player); }
        } catch (err) { logError("refresh lighting", err); }
      }, delay);
    });
  }

  /** One chat message when fog or time could not be applied (so the cause is visible in-game). */
  private reportProblems(player: Player): void {
    if (player.dimension.id !== this.dimId) return; // never talk about the dimension to players who are not in it
    const d = this.diag;
    const fogBad = this.fogEnabled && !d.fog.startsWith("push ok");
    const timeBad = !/ok$/.test(d.time) || !/ok$/.test(d.cycle);
    // the first arrival always reports (so a missing fog is never silent); later ones only when something is wrong
    if (!fogBad && !timeBad && this.statusShown) return;
    this.statusShown = true;
    logError("effects", new Error("time: " + d.time + " | day cycle: " + d.cycle + " | fog: " + d.fog)); // console only, no chat
  }

  // ---- fog -------------------------------------------------------------------

  private runCmd(player: Player, command: string): boolean {
    if (!this.alive(player)) { this.lastCmdError = "player is not valid"; return false; }
    let error = "";
    try {
      const p = player as unknown as { runCommand?: (c: string) => unknown };
      if (typeof p.runCommand === "function") {
        const ok = this.succeeded(p.runCommand(command));
        if (ok) return true;
        error = "command ran but did nothing (successCount 0)";
      }
    } catch (err) { error = String((err as Error)?.message ?? err); }
    try {
      if (this.succeeded(player.dimension.runCommand(command.replace(/@s/g, `"${player.nameTag || player.name}"`)))) return true;
    } catch (err) { error = `${error}; ${String((err as Error)?.message ?? err)}`; }
    this.lastCmdError = error;
    return false;
  }

  private lastCmdError = "";

  /** Fog ids to try, in order (fog.json "ids" first, then dimension.json "fogId"); the one that worked is remembered. */
  private fogIds(): string[] {
    const out: string[] = [];
    const add = (v: unknown): void => { if (typeof v === "string" && v !== "" && !out.includes(v)) out.push(v); };
    add(this.workingFogId);
    for (const id of this.fog?.ids ?? []) add(id);
    add(this.dim.fogId);
    return out;
  }

  private workingFogId: string | undefined;

  private get layerId(): string {
    const v = this.fog?.layerId ?? this.dim.fogLayerId;
    return typeof v === "string" && v !== "" ? v : this.dimId.replace(/[^a-zA-Z0-9]/g, "_") + "_layer";
  }

  get fogEnabled(): boolean { return this.fog?.enabled !== false; }

  /** Pushes the fog layer using the first id that /fog accepts. */
  private pushFog(player: Player): boolean {
    const tried: string[] = [];
    for (const id of this.fogIds()) {
      if (this.runCmd(player, `fog @s push ${id} ${this.layerId}`)) {
        this.workingFogId = id;
        this.diag.fog = "push ok (" + id + ")";
        return true;
      }
      tried.push(id);
    }
    this.diag.fog = `push failed for [${tried.join(", ")}]: ${this.lastCmdError}`;
    return false;
  }

  applyFog(player: Player): void {
    if (!this.ready) return;
    const k = playerKey(player);
    if (!this.fogEnabled || this.fogged.has(k) || !this.isHere(player)) return;
    if (this.pushFog(player)) this.fogged.add(k);
  }

  /** Removes and pushes the fog layer again (never stacks). */
  forceFog(player: Player): void {
    if (!this.ready) return;
    if (!this.fogEnabled || !this.isHere(player)) return;
    const k = playerKey(player);
    this.runCmd(player, `fog @s remove ${this.layerId}`);
    this.fogged.delete(k);
    if (this.pushFog(player)) this.fogged.add(k);
  }

  /** Removes the fog layer. `force`: also when this script never pushed it (stale fog from an earlier session / reload). */
  clearFog(player: Player, force = false): void {
    const k = playerKey(player);
    if (!force && !this.fogged.has(k)) return;
    this.runCmd(player, `fog @s remove ${this.layerId}`);
    this.fogged.delete(k);
  }

  // ---- colour: biome of the generated chunks (sky / fog / water colours come from the biome's client data) ----

  private biomeOff = false;

  /** Paints one generated chunk with the biome from fog.json. Switches itself off after the first failure. */
  tintChunk(dimension: Dimension, kx: number, kz: number): void {
    const b = this.fog?.biome;
    if (!b || !b.enabled || this.biomeOff || typeof b.id !== "string" || b.id === "") return;
    const minY = Math.floor(b.minY), maxY = Math.min(Math.floor(b.maxY), minY + 127);
    try {
      const r = dimension.runCommand(`fillbiome ${kx * 16} ${minY} ${kz * 16} ${kx * 16 + 15} ${maxY} ${kz * 16 + 15} ${b.id}`);
      if (!this.succeeded(r)) throw new Error("fillbiome did nothing");
      this.diag.biome = "ok (" + b.id + ")";
    } catch (err) {
      this.biomeOff = true;
      let msg = "";
      try { msg = String((err as { message?: unknown })?.message ?? err); } catch { msg = "unknown"; }
      this.diag.biome = "failed, disabled: " + msg;
    }
  }

  // ---- music -------------------------------------------------------------------

  private stopNow(player: Player): void {
    if (!this.alive(player)) return;
    try { (player as unknown as { stopMusic?: () => void }).stopMusic?.(); } catch {}
    try { (player as unknown as { runCommand?: (c: string) => unknown }).runCommand?.("music stop"); } catch {}
  }

  private applyMusic(player: Player, stopBefore: boolean): void {
    const k = playerKey(player);
    if (!this.music.enabled || this.playing.has(k) || !this.isHere(player) || this.holding.has(k)) return;
    if (stopBefore) this.stopNow(player);
    try {
      const opts = { fade: this.music.fade, volume: this.music.volume };
      const p = player as unknown as { playMusic(id: string, o: unknown): void; queueMusic?(id: string, o: unknown): void };
      const list = this.playlist();
      if (this.music.mode === "playlist" && list.length > 0) {
        // the first track plays now, the rest is queued (the game has no "track ended" event, so the list is queued several times)
        p.playMusic(list[0], { ...opts, loop: false });
        for (let i = 1; i < list.length; i++) { try { p.queueMusic?.(list[i], { ...opts, loop: false }); } catch {} }
        const repeats = Math.max(1, Math.floor(this.music.playlistRepeats ?? 10));
        for (let r = 1; r < repeats; r++) {
          for (const id of this.playlist()) { try { p.queueMusic?.(id, { ...opts, loop: false }); } catch {} }
        }
      } else {
        p.playMusic(String(this.music.trackId), { ...opts, loop: this.music.loop });
      }
      this.playing.add(k);
      this.pending.delete(k);
    } catch (err) { logError("play music", err); }
  }

  /** Valid track ids of music.json "tracks" (strings only), shuffled when "shuffle" is on. */
  private playlist(): string[] {
    const list = (this.music.tracks ?? []).filter((t): t is string => typeof t === "string" && t !== "");
    if (this.music.shuffle) {
      for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
    }
    return list;
  }

  clearMusic(player: Player): void {
    const k = playerKey(player);
    const had = this.playing.has(k) || this.pending.has(k);
    this.pending.delete(k);
    this.playing.delete(k);
    if (had) this.stopNow(player);
  }

  scheduleMusic(player: Player): void {
    if (!this.ready) return;
    if (!this.music.enabled) return;
    const k = playerKey(player);
    this.pending.add(k);

    system.runTimeout(() => {
      try { if (this.pending.has(k) && this.isHere(player) && !this.holding.has(k)) this.stopNow(player); } catch {}
    }, this.music.stopDelayTicks);

    const attempt = (fallback: boolean): void => {
      try {
        if (!this.pending.has(k)) return;
        if (!this.isHere(player) || this.holding.has(k)) { if (!this.holding.has(k)) this.pending.delete(k); return; }
        if (this.playing.has(k)) { this.pending.delete(k); return; }
        this.applyMusic(player, fallback);
      } catch {}
    };
    system.runTimeout(() => attempt(false), this.music.primaryDelayTicks);
    system.runTimeout(() => attempt(true), this.music.fallbackDelayTicks);
  }

  // ---- player lifecycle -------------------------------------------------

  onEnter(player: Player): void {
    this.forceFog(player);
    this.applyNight();
    this.refreshLighting(player);
    this.clearMusic(player);
    this.scheduleMusic(player);
  }

  onLeave(player: Player, force = false): void {
    this.pendingFx.delete(playerKey(player));
    this.clearFog(player, force);
    this.clearMusic(player);
    this.holding.delete(playerKey(player));
  }

  /** Removes everything if the player is no longer in the dimension (periodic sweep). */
  sweep(player: Player): void {
    if (!this.ready) return;
    if (!this.isHere(player)) { this.fogTicks.delete(playerKey(player)); this.onLeave(player); return; }
    this.applyFog(player);
    // the client can drop the fog layer silently (respawn, teleport): push it again every 5 seconds
    const k = playerKey(player);
    if (system.currentTick - (this.fogTicks.get(k) ?? 0) >= Math.max(20, this.fog?.refreshTicks ?? 100)) {
      this.fogTicks.set(k, system.currentTick);
      if (!this.holding.has(k)) this.forceFog(player);
    }
  }

  private readonly fogTicks = new Map<string, number>();
}
