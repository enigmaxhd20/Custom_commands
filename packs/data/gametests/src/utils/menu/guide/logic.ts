import { system, world, Player, Dimension, ItemTypes } from '@minecraft/server';

// ---------- dados ----------
const STORE_KEY = 'bs:custom_commands';

export interface Step {
  cmd: string; // sem "/"
  delay: number; // segundos antes de executar
  dependent?: boolean; // só roda se a etapa anterior teve sucesso
  timeout?: number; // segundos tentando até funcionar (0 = uma tentativa)
}

export interface Saved {
  name: string;
  kind: 'command' | 'teleport';
  steps?: Step[]; // comandos
  command?: string; // formato antigo: "a; b; c" (migrado em getSteps)
  chain?: boolean; // ligado: sequencial / desligado: todas começam juntas
  pos?: { x: number; y: number; z: number };
  dim?: string;
  allowBlock?: boolean; // padrão: permitido (só false bloqueia)
  category?: string; // só organização (comandos e teleportes)
  feedback?: boolean; // padrão: ligado (só false silencia)
  errorMessage?: string; // texto enviado quando algo falha
  item?: string; // item que executa o comando ao ser usado
}

export const blockAllowed = (c: Saved) => c.allowBlock !== false;

// normaliza etapas (inclui formatos antigos)
export const getSteps = (c: Saved): Step[] => {
  const raw: Step[] =
    c.steps ??
    (c.command ?? '')
      .split(';')
      .map((s) => s.trim().replace(/^\//, ''))
      .filter(Boolean)
      .map((cmd) => ({ cmd, delay: 0 }));

  return raw.map((s, i) => ({
    cmd: s.cmd,
    delay: s.delay ?? 0,
    timeout: s.timeout ?? 0,
    // cadeias antigas paravam na falha: equivale a cada etapa ser dependente
    dependent: s.dependent ?? (c.chain === true && i > 0),
  }));
};

export const loadAll = (): Saved[] => {
  try {
    return JSON.parse(String(world.getDynamicProperty(STORE_KEY) ?? '[]'));
  } catch {
    return [];
  }
};
export const saveAll = (list: Saved[]) =>
  world.setDynamicProperty(STORE_KEY, JSON.stringify(list));

export const upsert = (entry: Saved) => {
  const list = loadAll().filter(
    (c) => c.name.toLowerCase() !== entry.name.toLowerCase(),
  );
  list.push(entry);
  saveAll(list);
};

// nomes sem espaço, para funcionarem como argumento do comando
export const cleanName = (s: string) => s.trim().replace(/\s+/g, '_');

export const DIMENSIONS = [
  { label: 'Overworld', value: 0 },
  { label: 'Nether', value: 1 },
  { label: 'The End', value: 2 },
];
export const DIM_IDS = ['overworld', 'nether', 'the_end'];
export const dimIndex = (id: string) =>
  Math.max(0, DIM_IDS.indexOf(id.replace('minecraft:', '')));

export const coords = (c: Saved) =>
  c.pos ? `${c.pos.x} ${c.pos.y} ${c.pos.z} (${c.dim ?? 'overworld'})` : '';

const stepText = (s: Step) => {
  const tags = [
    s.delay ? `+${s.delay}s` : '',
    s.dependent ? 'dep' : '',
    s.timeout ? `wait ${s.timeout}s` : '',
  ]
    .filter(Boolean)
    .join(', ');
  return `/${s.cmd}${tags ? ` (${tags})` : ''}`;
};

export const describe = (c: Saved) =>
  c.kind === 'teleport'
    ? `Teleport: ${coords(c)}`
    : getSteps(c)
        .map(stepText)
        .join(c.chain ? '  →  ' : '  |  ');

export const usage = (c: Saved) =>
  c.kind === 'teleport' ? `/bs:run ${c.name} @p` : `/bs:run ${c.name}`;

export const parsePos = (text: string) => {
  const n = text
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (n.length !== 3 || n.some((v) => !Number.isFinite(v))) return undefined;
  return { x: n[0], y: n[1], z: n[2] };
};

// ---------- texto das caixas e itens ----------
// separa "a; b" em dois comandos, ignorando ";" entre aspas, [] ou {}
// use "\;" para escrever um ";" de verdade (ex.: em /say)
export const splitCommands = (text: string): string[] => {
  const out: string[] = [];
  let part = '';
  let quoted = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === ';' && !quoted) {
      part += ';';
      i++;
      continue;
    }
    if (ch === '"' && text[i - 1] !== '\\') quoted = !quoted;
    if (!quoted && (ch === '[' || ch === '{')) depth++;
    if (!quoted && (ch === ']' || ch === '}')) depth--;
    if ((ch === ';' && !quoted && depth <= 0) || ch === '\n') {
      out.push(part);
      part = '';
    } else part += ch;
  }
  out.push(part);
  return out.map((c) => c.trim().replace(/^\//, '')).filter(Boolean);
};

// ao salvar de novo, um ";" literal precisa voltar a ser "\;"
export const escapeCommand = (cmd: string): string => {
  const parts = splitCommands(cmd);
  // só protege comandos de texto; nos demais, o ";" separa etapas
  const isText =
    /^(say|me|tell|msg|w|title)\b/.test(cmd) && !/;\s*\//.test(cmd);
  return isText && parts.length > 1 ? cmd.replace(/;/g, '\\;') : cmd;
};

// "stick" -> "minecraft:stick"; vazio = sem item
export const normalizeItem = (text: string) => {
  const id = text.trim().toLowerCase();
  return !id || id.includes(':') ? id : `minecraft:${id}`;
};
export const itemExists = (id: string) => ItemTypes.get(id) !== undefined;
export const findByItem = (id: string) => loadAll().find((c) => c.item === id);

// ---------- execução ----------
const later = (fn: () => void, seconds: number) =>
  seconds > 0
    ? system.runTimeout(fn, Math.max(1, Math.round(seconds * 20)))
    : system.run(fn);

// envia ao jogador, a menos que o comando esteja sem feedback
const tell = (
  c: Saved,
  targets: Player[],
  message: Parameters<Player['sendMessage']>[0],
) => {
  if (c.feedback === false) return;
  for (const t of targets) {
    try {
      t.sendMessage(message);
    } catch {
      // jogador saiu
    }
  }
};

// step 0 = erro que não pertence a uma etapa
const reportError = (
  c: Saved,
  targets: Player[],
  step: number,
  reason: string,
) => {
  console.warn(`[bs:run] ${c.name}: step ${step}: ${reason}`);
  if (c.errorMessage) tell(c, targets, `§c${c.errorMessage}`);
  if (step > 0) {
    tell(c, targets, {
      translate: 'menu.step_failed',
      with: [String(step)],
    });
  }
  tell(c, targets, `§7${reason}`);
};

// undefined = sucesso; senão, o motivo da falha
const tryRun = (
  cmd: string,
  targets: Player[],
  dim: Dimension,
): string | undefined => {
  try {
    const sources: (Player | Dimension)[] = targets.length ? targets : [dim];
    let ok = true;
    for (const source of sources) {
      if (source.runCommand(cmd).successCount === 0) ok = false;
    }
    return ok ? undefined : `/${cmd}: successCount 0`;
  } catch (e) {
    return `/${cmd}: ${e}`;
  }
};

// tenta até funcionar ou até estourar o tempo de resposta da etapa
function runStep(
  s: Step,
  targets: Player[],
  dim: Dimension,
  done: (error?: string) => void,
) {
  const started = system.currentTick;
  const limit = Math.round((s.timeout ?? 0) * 20);

  const attempt = () => {
    const error = tryRun(s.cmd, targets, dim);
    if (!error) return done();
    if (system.currentTick - started >= limit) return done(error);
    system.runTimeout(attempt, 5);
  };
  attempt();
}

function runSteps(c: Saved, targets: Player[], dim: Dimension) {
  const steps = getSteps(c);
  let pending = steps.length;
  let failed = false;

  // chamado uma vez por etapa; a última envia o aviso de sucesso
  const finish = (i: number, error?: string) => {
    if (error) {
      failed = true;
      reportError(c, targets, i + 1, error);
    }
    if (--pending === 0 && !failed) {
      tell(c, targets, { translate: 'menu.executed', with: [c.name] });
    }
  };

  if (c.chain) {
    // sequencial: atraso conta a partir da etapa anterior
    let prevOk = true;
    const next = (i: number) => {
      if (i >= steps.length) return;
      const s = steps[i];

      // dependente: pula (sem esperar) se a anterior não teve sucesso
      if (i > 0 && s.dependent && !prevOk) {
        tell(c, targets, {
          translate: 'menu.step_skipped',
          with: [String(i + 1)],
        });
        finish(i);
        next(i + 1);
        return;
      }

      later(() => {
        runStep(s, targets, dim, (error) => {
          prevOk = !error;
          finish(i, error);
          next(i + 1);
        });
      }, s.delay);
    };
    next(0);
    return;
  }

  // sem cadeia: todas começam juntas, cada uma após o seu atraso
  steps.forEach((s, i) => {
    later(() => runStep(s, targets, dim, (e) => finish(i, e)), s.delay);
  });
}

// targets: jogadores que recebem o teleporte / executam o comando
// dim: dimensão usada quando não há alvo (command block)
export function execute(c: Saved, targets: Player[], dim: Dimension): boolean {
  try {
    if (c.kind === 'teleport') {
      if (!c.pos || !targets.length) return false;
      const dimension = world.getDimension(c.dim ?? 'overworld');
      for (const t of targets) t.teleport(c.pos, { dimension });
      tell(c, targets, { translate: 'menu.teleported', with: [c.name] });
      return true;
    }

    if (!getSteps(c).length) return false;
    runSteps(c, targets, dim);
    return true;
  } catch (e) {
    reportError(c, targets, 0, String(e));
    return false;
  }
}
