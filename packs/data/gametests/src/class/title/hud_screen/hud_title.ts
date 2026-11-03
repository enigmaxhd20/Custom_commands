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

/** Conteúdo aceito pelo título/subtítulo: texto, RawMessage ou lista de RawMessage. */
export type TitleContent = string | RawMessage | RawMessage[];

type Value = string | number | RawMessage | RawMessage[] | undefined;

/**
 * Campos de largura fixa (number/text) e, no máximo, um campo livre no fim (tail).
 * O tail aceita texto ou RawMessage, então serve para o waila.
 */
export type FieldDef =
	| { key: string; kind: "number"; width: number }
	| { key: string; kind: "text"; width: number }
	| { key: string; kind: "tail"; maxLength?: number }; // sem maxLength = sem limite

export interface FieldLayout {
	key: string;
	kind: FieldDef["kind"];
	start: number;
	end: number | null; // null = vai até o fim (tail)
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
 * Eventos do HudTitle. Para criar um novo, adicione a chave aqui, chame this.emit("nome", ...)
 * no ponto certo e use hud.on("nome", listener).
 */
export interface HudEvents {
	/** Logo depois de o título ser enviado ao jogador (alteração, reenvio periódico ou refresh). */
	sent: (player: Player, frame: Frame) => void;
}

export type HudEventName = keyof HudEvents;

/**
 * Dono único do título e do subtítulo.
 * Ninguém mais chama setTitle, sendMessage de título ou "title @s reset".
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
		if (tails.length > 1) throw new Error("HudTitle: só pode haver um campo 'tail'.");
		if (tails.length === 1 && fields[fields.length - 1].kind !== "tail") {
			throw new Error("HudTitle: o campo 'tail' precisa ser o último.");
		}
		if (new Set(fields.map((f) => f.key)).size !== fields.length) {
			throw new Error("HudTitle: chaves de campo duplicadas.");
		}

		const tail = tails[0];
		this.tailKey = tail?.key;
		this.tailMax = tail && tail.kind === "tail" ? (tail.maxLength ?? Number.POSITIVE_INFINITY) : 0;
		this.resendTicks = options.resendTicks ?? 40;
		this.checkTicks = options.checkTicks ?? 2;
		this.stayDuration = options.stayDuration ?? TicksPerSecond * 60;
	}

	// ---------- API pública ----------

	/** Define um campo qualquer. Números e textos fixos; o tail também aceita RawMessage. */
	set(player: Player, key: string, value: Value): void {
		if (!this.fields.some((f) => f.key === key)) return; // chave desconhecida é ignorada
		this.stateOf(player).fields[key] = value;
		this.markDirty(player);
	}

	/** Define só o subtítulo (undefined = sem subtítulo). */
	setSubtitle(player: Player, subtitle?: TitleContent): void {
		this.stateOf(player).subtitle = subtitle;
		this.markDirty(player);
	}

	/** Atalho do waila: título (campo tail) e subtítulo de uma vez. */
	setTail(player: Player, title: TitleContent, subtitle?: TitleContent): void {
		if (this.tailKey === undefined) throw new Error("HudTitle: não há campo 'tail'.");
		const st = this.stateOf(player);
		st.fields[this.tailKey] = Array.isArray(title) ? { rawtext: title } : title;
		st.subtitle = subtitle;
		this.markDirty(player);
	}

	/** Esvazia o waila (tail + subtítulo) sem mexer nos outros campos. Substitui "title @s reset". */
	clearTail(player: Player): void {
		const st = this.stateOf(player);
		if (this.tailKey !== undefined) st.fields[this.tailKey] = undefined;
		st.subtitle = undefined;
		this.markDirty(player);
	}

	/**
	 * Esquece o que já foi enviado e reenvia o quadro no próximo tick.
	 * Use quando o cliente perdeu o título (entrada no mundo, respawn) e o reenvio periódico está desligado.
	 */
	refresh(player: Player): void {
		this.lastSent.delete(player.id);
		this.markDirty(player);
	}

	/**
	 * Registra um listener de evento. Retorna a função que o remove.
	 * Ex.: const off = hud.on("sent", (player) => resendIcon(player));
	 */
	on<K extends HudEventName>(event: K, listener: HudEvents[K]): () => void {
		const set = this.listeners[event] as Set<HudEvents[K]>;
		set.add(listener);
		return () => {
			set.delete(listener);
		};
	}

	/** Atalho de on("sent", ...): roda logo depois de o título ser enviado. */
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

		// o cliente perde o título ao entrar/renascer: reenvia o quadro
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

	/** Recebe dados de outros addons: /scriptevent hud:thirst 80 */
	listenScriptEvents(namespace = "hud"): void {
		if (this.scriptHandler) return;
		this.scriptHandler = (e) => {
			const [ns, key] = e.id.split(":");
			if (ns !== namespace || !key) return;
			if (e.sourceEntity instanceof Player) this.set(e.sourceEntity, key, e.message);
		};
		system.afterEvents.scriptEventReceive.subscribe(this.scriptHandler);
	}

	// ---------- Eventos ----------

	/** Chama os listeners do evento. Um listener que falha não derruba os outros nem o envio. */
	private emit<K extends HudEventName>(event: K, ...args: Parameters<HudEvents[K]>): void {
		for (const listener of this.listeners[event] as Set<(...a: Parameters<HudEvents[K]>) => void>) {
			try {
				listener(...args);
			} catch (error) {
				console.warn(`HudTitle: listener de "${event}" falhou: ${error}`);
			}
		}
	}

	// ---------- Envio ----------

	private stateOf(player: Player): PlayerState {
		let st = this.state.get(player.id);
		if (!st) {
			st = { fields: {} };
			this.state.set(player.id, st);
		}
		return st;
	}

	/** Agrupa várias alterações no mesmo tick em um único envio, no tick seguinte. */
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
				// no envio por alteração, só manda se o quadro realmente mudou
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

		// se havia subtítulo e agora não há, manda um subtítulo vazio uma vez para limpá-lo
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

	// ---------- Montagem do quadro ----------

	private render(player: Player): Frame {
		const st = this.state.get(player.id);
		let header = MARKER;
		let tail: Value;

		for (const f of this.fields) {
			const v = st?.fields[f.key];
			if (f.kind === "tail") tail = v;
			else header += this.encode(f, v);
		}

		const subtitle = normalize(st?.subtitle);

		// tail com RawMessage: o cabeçalho fixo vira o primeiro item do rawtext
		if (tail !== undefined && typeof tail === "object") {
			const parts = Array.isArray(tail) ? tail : [tail];
			return { title: { rawtext: [{ text: header }, ...parts] }, subtitle };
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
			case "tail":
				return "";
		}
	}

	// ---------- Documentação para a UI ----------

	/** Posições de cada campo dentro do título. */
	layout(): FieldLayout[] {
		let pos = MARKER.length;
		return this.fields.map((f) => {
			const start = pos;
			if (f.kind === "tail") return { key: f.key, kind: f.kind, start, end: null };
			pos += f.width;
			return { key: f.key, kind: f.kind, start, end: pos };
		});
	}

	/** Quantos caracteres o cabeçalho fixo ocupa antes do tail (o que o waila precisa pular). */
	headerLength(): number {
		const tail = this.layout().find((l) => l.end === null);
		if (tail) return tail.start;
		const last = this.layout().at(-1);
		return last?.end ?? MARKER.length;
	}

	/** Expressão de binding (#text) para extrair um campo no hud_screen.json. */
	uiTextExpression(key: string): string {
		const f = this.layout().find((l) => l.key === key);
		if (!f) throw new Error(`Campo desconhecido: ${key}`);
		const upTo = (n: number) => `('%.${n}s' * ${T})`;
		if (f.end === null) return `(${T} - ${upTo(f.start)})`;
		const slice = `(${upTo(f.end)} - ${upTo(f.start)})`;
		// uma subtração por posição do campo: funciona mesmo se "-" remover só a primeira ocorrência
		return f.kind === "text" ? `(${slice}${` - '${PAD}'`.repeat(f.end - f.start)})` : slice;
	}

	/**
	 * Resumo do quadro com as expressões de cada campo, calculadas a partir das larguras
	 * definidas na lista de campos. Imprima uma vez (console.warn(hud.describeUi())) e copie
	 * os números para o JSON, assim a UI nunca fica com contagem diferente da do script.
	 */
	describeUi(): string {
		const lines = [
			`cabeçalho (o que a Waila remove): ${this.headerLength()}`,
			`visível: ${this.uiVisibleExpression()}`,
		];
		for (const l of this.layout()) {
			const range = l.end === null ? `${l.start}-fim` : `${l.start}-${l.end - 1}`;
			lines.push(`${l.key} [${range}]: ${this.uiTextExpression(l.key)}`);
		}
		return lines.join("\n");
	}

	/** Expressão de binding (#visible) que só mostra o HUD quando o título é o nosso. */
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

function normalize(content?: TitleContent): string | RawMessage | undefined {
	if (content === undefined || content === "") return undefined;
	return Array.isArray(content) ? { rawtext: content } : content;
}

// ---------------- Instância única ----------------

// Os campos vêm de hud_fields.json (um único lugar para script e UI).
// O campo "tail" (waila) precisa ser o último do arquivo.
export const hud = new HudTitle(fieldsJson as FieldDef[], {
	resendTicks: Number.POSITIVE_INFINITY, // só reenvia quando algum campo muda (ou no respawn)
	stayDuration: 20 * 60 * 60 * 24, // 24 h: o título fica na tela o tempo todo
});

hud.listenScriptEvents("hud");
hud.start();

// Se um /title de terceiros sobrescrever o HUD, chame hud.refresh(player) para restaurá-lo.
