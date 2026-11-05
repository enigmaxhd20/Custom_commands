import {
	Player,
	PlayerLeaveAfterEvent,
	PlayerSpawnAfterEvent,
	RawMessage,
	ScriptEventCommandMessageAfterEvent,
	TicksPerSecond,
	TitleDisplayOptions,
	system,
	world,
} from "@minecraft/server";
import fieldsJson from "./data/hud_fields.json";

const MARKER = "_hud";
const PAD = "~";
const T = "#hud_title_text_string";
const EMPTY_SUBTITLE = " ";

/** Content accepted by the title/subtitle: text, RawMessage or a list of RawMessage. */
export type TitleContent = string | RawMessage | RawMessage[];

type Value = string | number | RawMessage | RawMessage[] | undefined;

/**
 * Fixed-width fields (number/text/rawtext) and, at most, one free field at the end (tail).
 * The tail accepts text or RawMessage, so it works for waila.
 *
 * "rawtext": fixed-width field that accepts a translation (string = translation key, or RawMessage).
 * The script cannot cut a translated text, so the value translated in the .lang file must be
 * EXACTLY `width` characters long, padded with "~" (e.g. "Hungry~~~~~~" for width 12).
 * A shorter/longer value, or a missing key, misaligns every field after it (waila included).
 */
export type FieldDef =
	| { key: string; kind: "number"; width: number }
	| { key: string; kind: "text"; width: number }
	| { key: string; kind: "rawtext"; width: number }
	| { key: string; kind: "tail"; maxLength?: number }; // no maxLength = no limit

export interface FieldLayout {
	key: string;
	kind: FieldDef["kind"];
	start: number;
	end: number | null; // null = runs to the end (tail)
}

interface PlayerState {
	fields: Record<string, Value>;
	subtitle?: TitleContent;
}

interface Sent {
	key: string;
	tick: number;
	hadSubtitle: boolean;
}

export interface Frame {
	title: string | RawMessage;
	subtitle?: string | RawMessage;
}

/**
 * HudTitle events. To create a new one, add the key here, call this.emit("name", ...)
 * at the right place and use hud.on("name", listener).
 */
export interface HudEvents {
	/** Right after the title is sent to the player (change, periodic resend or refresh). */
	sent: (player: Player, frame: Frame) => void;
}

export type HudEventName = keyof HudEvents;

/**
 * Single owner of the title and subtitle.
 * Nobody else calls setTitle, sends a title message or runs "title @s reset".
 */
export class HudTitle {
	private readonly state = new Map<string, PlayerState>();
	private readonly lastSent = new Map<string, Sent>();
	private readonly listeners: { [K in HudEventName]: Set<HudEvents[K]> } = {
		sent: new Set(),
	};
	private readonly tailKey: string | undefined;
	private readonly tailMax: number;
	private readonly resendTicks: number;
	private readonly checkTicks: number;
	private readonly stayDuration: number;

	private dirty = new Set<string>();
	private flushScheduled = false;
	private runId: number | undefined;
	private leaveHandler: ((e: PlayerLeaveAfterEvent) => void) | undefined;
	private spawnHandler: ((e: PlayerSpawnAfterEvent) => void) | undefined;
	private scriptHandler: ((e: ScriptEventCommandMessageAfterEvent) => void) | undefined;

	constructor(
		private readonly fields: readonly FieldDef[],
		options: { resendTicks?: number; checkTicks?: number; stayDuration?: number } = {},
	) {
		const tails = fields.filter((f) => f.kind === "tail");
		if (tails.length > 1) throw new Error("HudTitle: there can be only one 'tail' field.");
		if (tails.length === 1 && fields[fields.length - 1].kind !== "tail") {
			throw new Error("HudTitle: the 'tail' field must be the last one.");
		}
		if (new Set(fields.map((f) => f.key)).size !== fields.length) {
			throw new Error("HudTitle: duplicate field keys.");
		}

		const tail = tails[0];
		this.tailKey = tail?.key;
		this.tailMax = tail && tail.kind === "tail" ? (tail.maxLength ?? Number.POSITIVE_INFINITY) : 0;
		this.resendTicks = options.resendTicks ?? 40;
		this.checkTicks = options.checkTicks ?? 2;
		this.stayDuration = options.stayDuration ?? TicksPerSecond * 60;
	}

	// ---------- Public API ----------

	/** Sets any field. Numbers and fixed texts; the tail also accepts RawMessage. */
	set(player: Player, key: string, value: Value): void {
		if (!this.fields.some((f) => f.key === key)) return; // unknown key is ignored
		this.stateOf(player).fields[key] = value;
		this.markDirty(player);
	}

	/** Sets only the subtitle (undefined = no subtitle). */
	setSubtitle(player: Player, subtitle?: TitleContent): void {
		this.stateOf(player).subtitle = subtitle;
		this.markDirty(player);
	}

	/** Waila shortcut: title (tail field) and subtitle at once. */
	setTail(player: Player, title: TitleContent, subtitle?: TitleContent): void {
		if (this.tailKey === undefined) throw new Error("HudTitle: there is no 'tail' field.");
		const st = this.stateOf(player);
		st.fields[this.tailKey] = Array.isArray(title) ? { rawtext: title } : title;
		st.subtitle = subtitle;
		this.markDirty(player);
	}

	/** Empties waila (tail + subtitle) without touching the other fields. Replaces "title @s reset". */
	clearTail(player: Player): void {
		const st = this.stateOf(player);
		if (this.tailKey !== undefined) st.fields[this.tailKey] = undefined;
		st.subtitle = undefined;
		this.markDirty(player);
	}

	/**
	 * Forgets what was already sent and resends the frame on the next tick.
	 * Use it when the client lost the title (joining the world, respawn) and periodic resend is off.
	 */
	refresh(player: Player): void {
		this.lastSent.delete(player.id);
		this.markDirty(player);
	}

	/**
	 * Registers an event listener. Returns the function that removes it.
	 * E.g.: const off = hud.on("sent", (player) => resendIcon(player));
	 */
	on<K extends HudEventName>(event: K, listener: HudEvents[K]): () => void {
		const set = this.listeners[event] as Set<HudEvents[K]>;
		set.add(listener);
		return () => {
			set.delete(listener);
		};
	}

	/** Shortcut for on("sent", ...): runs right after the title is sent. */
	onSent(listener: HudEvents["sent"]): () => void {
		return this.on("sent", listener);
	}

	start(): void {
		if (this.runId !== undefined) return;

		this.runId = system.runInterval(() => {
			const now = system.currentTick;
			for (const player of world.getAllPlayers()) {
				this.flush(player, now, this.resendTicks);
			}
		}, this.checkTicks);

		this.leaveHandler = (e) => {
			this.state.delete(e.playerId);
			this.lastSent.delete(e.playerId);
			this.dirty.delete(e.playerId);
		};
		world.afterEvents.playerLeave.subscribe(this.leaveHandler);

		// the client loses the title when joining/respawning: resend the frame
		this.spawnHandler = (e) => this.refresh(e.player);
		world.afterEvents.playerSpawn.subscribe(this.spawnHandler);
	}

	stop(): void {
		if (this.runId !== undefined) system.clearRun(this.runId);
		this.runId = undefined;
		if (this.leaveHandler) world.afterEvents.playerLeave.unsubscribe(this.leaveHandler);
		if (this.spawnHandler) world.afterEvents.playerSpawn.unsubscribe(this.spawnHandler);
		if (this.scriptHandler) system.afterEvents.scriptEventReceive.unsubscribe(this.scriptHandler);
		this.leaveHandler = undefined;
		this.spawnHandler = undefined;
		this.scriptHandler = undefined;
	}

	/** Receives data from other addons: /scriptevent hud:thirst 80 */
	listenScriptEvents(namespace = "hud"): void {
		if (this.scriptHandler) return;
		this.scriptHandler = (e) => {
			const [ns, key] = e.id.split(":");
			if (ns !== namespace || !key) return;
			if (e.sourceEntity instanceof Player) this.set(e.sourceEntity, key, e.message);
		};
		system.afterEvents.scriptEventReceive.subscribe(this.scriptHandler);
	}

	// ---------- Events ----------

	/** Calls the event listeners. A failing listener does not break the others or the send. */
	private emit<K extends HudEventName>(event: K, ...args: Parameters<HudEvents[K]>): void {
		for (const listener of this.listeners[event] as Set<(...a: Parameters<HudEvents[K]>) => void>) {
			try {
				listener(...args);
			} catch (error) {
				console.warn(`HudTitle: "${event}" listener failed: ${error}`);
			}
		}
	}

	// ---------- Sending ----------

	private stateOf(player: Player): PlayerState {
		let st = this.state.get(player.id);
		if (!st) {
			st = { fields: {} };
			this.state.set(player.id, st);
		}
		return st;
	}

	/** Groups several changes made in the same tick into a single send, on the next tick. */
	private markDirty(player: Player): void {
		this.dirty.add(player.id);
		if (this.flushScheduled) return;
		this.flushScheduled = true;

		system.run(() => {
			this.flushScheduled = false;
			const ids = this.dirty;
			this.dirty = new Set();
			const now = system.currentTick;
			for (const player of world.getAllPlayers()) {
				// when sending because of a change, only send if the frame really changed
				if (ids.has(player.id)) this.flush(player, now, Number.POSITIVE_INFINITY);
			}
		});
	}

	private flush(player: Player, now: number, resendTicks: number): void {
		if (!player.isValid) return;

		const frame = this.render(player);
		const key = JSON.stringify([frame.title, frame.subtitle ?? null]);
		const prev = this.lastSent.get(player.id);
		if (prev && prev.key === key && now - prev.tick < resendTicks) return;

		// if there was a subtitle and now there is none, send an empty subtitle once to clear it
		const subtitle = frame.subtitle ?? (prev?.hadSubtitle ? EMPTY_SUBTITLE : undefined);

		const options: TitleDisplayOptions = {
			fadeInDuration: 0,
			fadeOutDuration: 0,
			stayDuration: this.stayDuration,
			...(subtitle !== undefined && { subtitle }),
		};

		player.onScreenDisplay.setTitle(frame.title, options);
		this.lastSent.set(player.id, { key, tick: now, hadSubtitle: frame.subtitle !== undefined });

		this.emit("sent", player, frame);
	}

	// ---------- Frame assembly ----------

	private render(player: Player): Frame {
		const st = this.state.get(player.id);
		let header = MARKER;
		let tail: Value;
		const parts: RawMessage[] = []; // rawtext items (only used if the frame has a rawtext field)

		for (const f of this.fields) {
			const v = st?.fields[f.key];
			if (f.kind === "tail") tail = v;
			else if (f.kind === "rawtext") {
				if (v === undefined || v === "") {
					// no value: fill with "~" and the title stays a plain string
					header += PAD.repeat(f.width);
				} else {
					// the fixed text accumulated so far becomes a "text" item and the field enters as a translation
					parts.push({ text: header });
					header = "";
					parts.push(toRaw(v));
				}
			} else header += this.encode(f, v);
		}

		const subtitle = normalize(st?.subtitle);
		const tailIsRaw = tail !== undefined && typeof tail === "object";

		// there is rawtext (translated field or tail with RawMessage): the whole title becomes a rawtext
		if (parts.length > 0 || tailIsRaw) {
			const tailParts: RawMessage[] = tailIsRaw
				? Array.isArray(tail)
					? tail
					: [tail as RawMessage]
				: this.tailKey !== undefined && tail !== undefined
					? [{ text: clean(tail).slice(0, this.tailMax) }]
					: [];
			return { title: { rawtext: [...parts, { text: header }, ...tailParts] }, subtitle };
		}

		const text = this.tailKey !== undefined ? clean(tail).slice(0, this.tailMax) : "";
		return { title: header + text, subtitle };
	}

	private encode(field: FieldDef, value: Value): string {
		switch (field.kind) {
			case "number": {
				const max = 10 ** field.width - 1;
				const n = Math.min(max, Math.max(0, Math.round(Number(primitive(value)) || 0)));
				return String(n).padStart(field.width, "0");
			}
			case "text":
				return clean(value).slice(0, field.width).padEnd(field.width, PAD);
			case "rawtext": // assembled in render (needs a RawMessage); here only the empty padding
				return PAD.repeat(field.width);
			case "tail":
				return "";
		}
	}

	// ---------- UI documentation ----------

	/** Position of each field inside the title. */
	layout(): FieldLayout[] {
		let pos = MARKER.length;
		return this.fields.map((f) => {
			const start = pos;
			if (f.kind === "tail") return { key: f.key, kind: f.kind, start, end: null };
			pos += f.width;
			return { key: f.key, kind: f.kind, start, end: pos };
		});
	}

	/** How many characters the fixed header takes before the tail (what waila needs to skip). */
	headerLength(): number {
		const tail = this.layout().find((l) => l.end === null);
		if (tail) return tail.start;
		const last = this.layout().at(-1);
		return last?.end ?? MARKER.length;
	}

	/** Binding expression (#text) to extract a field in hud_screen.json. */
	uiTextExpression(key: string): string {
		const f = this.layout().find((l) => l.key === key);
		if (!f) throw new Error(`Unknown field: ${key}`);
		const upTo = (n: number) => `('%.${n}s' * ${T})`;
		if (f.end === null) return `(${T} - ${upTo(f.start)})`;
		const slice = `(${upTo(f.end)} - ${upTo(f.start)})`;
		// one subtraction per field position: works even if "-" removes only the first occurrence
		return f.kind === "text" || f.kind === "rawtext"
			? `(${slice}${` - '${PAD}'`.repeat(f.end - f.start)})`
			: slice;
	}

	/**
	 * Frame summary with the expression of each field, computed from the widths
	 * defined in the field list. Print it once (console.warn(hud.describeUi())) and copy
	 * the numbers to the JSON, so the UI never ends up with a different count from the script.
	 */
	describeUi(): string {
		const lines = [
			`header (what Waila strips): ${this.headerLength()}`,
			`visible: ${this.uiVisibleExpression()}`,
		];
		for (const l of this.layout()) {
			const range = l.end === null ? `${l.start}-end` : `${l.start}-${l.end - 1}`;
			lines.push(`${l.key} [${range}]: ${this.uiTextExpression(l.key)}`);
		}
		return lines.join("\n");
	}

	/** Binding expression (#visible) that only shows the HUD when the title is ours. */
	uiVisibleExpression(): string {
		return `(('%.${MARKER.length}s' * ${T}) = '${MARKER}')`;
	}
}

function primitive(value: Value): string | number {
	return typeof value === "string" || typeof value === "number" ? value : "";
}

function clean(value: Value): string {
	return String(primitive(value))
		.replace(/[\n\r§]/g, "")
		.split(PAD)
		.join("");
}

/** Value of a rawtext field -> RawMessage: string = translation key, list = rawtext. */
function toRaw(value: Value): RawMessage {
	if (typeof value === "string") return { translate: value };
	if (typeof value === "number") return { text: String(value) };
	if (Array.isArray(value)) return { rawtext: value };
	return value ?? { text: "" };
}

function normalize(content?: TitleContent): string | RawMessage | undefined {
	if (content === undefined || content === "") return undefined;
	return Array.isArray(content) ? { rawtext: content } : content;
}

// ---------------- Single instance ----------------

// The fields come from hud_fields.json (a single place for script and UI).
// The "tail" field (waila) must be the last one in the file.
export const hud = new HudTitle(fieldsJson as FieldDef[], {
	resendTicks: Number.POSITIVE_INFINITY, // only resends when some field changes (or on respawn)
	stayDuration: 20 * 60 * 60 * 24, // 24 h: the title stays on screen all the time
});

hud.listenScriptEvents("hud");
hud.start();

// If a third-party /title overwrites the HUD, call hud.refresh(player) to restore it.
