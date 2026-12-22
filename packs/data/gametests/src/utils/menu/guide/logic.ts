import {
  system,
  world,
  Player,
  Dimension,
  ItemTypes,
  DimensionTypes,
  RawMessage,
  PlayerPermissionLevel,
} from '@minecraft/server';

// ---------- dados ----------
const STORE_KEY = 'bs:custom_commands';

export interface Step {
  cmd: string; // sem "/"
  delay: number; // segundos antes de executar
  dependent?: boolean; // só roda se a etapa anterior teve sucesso
  timeout?: number; // segundos tentando até funcionar (0 = uma tentativa)
  repeat?: number; // quantas vezes executa (padrão 1)
  interval?: number; // segundos entre repetições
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
  feedback?: boolean; // mensagem ao executar (só false desliga; erros sempre)
  successMessage?: string; // vazio = aviso padrão; {player} = nome do jogador
  errorMessage?: string; // texto enviado quando algo falha
  item?: string; // item que executa o comando ao ser usado
  adminOnly?: boolean; // só operadores executam
  cooldown?: number; // segundos entre usos, por jogador
}

export const isAdmin = (p: Player) =>
  p.playerPermissionLevel === PlayerPermissionLevel.Operator;

// trava geral, ligada por padrão: só operadores e command blocks executam
const LOCK_KEY = 'bs:admin_lock';
export const isAdminLock = () => world.getDynamicProperty(LOCK_KEY) !== false;
export const setAdminLock = (on: boolean) =>
  world.setDynamicProperty(LOCK_KEY, on);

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
    repeat: s.repeat ?? 1,
    interval: s.interval ?? 0,
    // cadeias antigas paravam na falha: equivale a cada etapa ser dependente
    dependent: s.dependent ?? (c.chain === true && i > 0),
  }));
};

// a lista é dividida em partes: cada dynamic property tem limite de tamanho
const CHUNK = 8000;
const partKey = (i: number) => (i ? `${STORE_KEY}:${i}` : STORE_KEY);

export const loadAll = (): Saved[] => {
  try {
    let text = '';
    for (let i = 0; ; i++) {
      const part = world.getDynamicProperty(partKey(i));
      if (typeof part !== 'string') break;
      text += part;
    }
    return JSON.parse(text || '[]');
  } catch (e) {
    console.error('[bs:store]', e);
    return [];
  }
};
export const saveAll = (list: Saved[]) => {
  const text = JSON.stringify(list);
  const total = Math.ceil(text.length / CHUNK);
  for (let i = 0; i < total; i++) {
    world.setDynamicProperty(
      partKey(i),
      text.slice(i * CHUNK, (i + 1) * CHUNK),
    );
  }
  // apaga sobras de quando a lista era maior
  for (let i = total; world.getDynamicProperty(partKey(i)) !== undefined; i++) {
    world.setDynamicProperty(partKey(i), undefined);
  }
};

export const upsert = (entry: Saved) => {
  const list = loadAll().filter(
    (c) => c.name.toLowerCase() !== entry.name.toLowerCase(),
  );
  list.push(entry);
  saveAll(list);
};

// nomes sem espaço, para funcionarem como argumento do comando
export const cleanName = (s: string) => s.trim().replace(/\s+/g, '_');

// ---------- dimensões (vanilla + registradas por qualquer addon) ----------
export const shortDim = (id: string) => id.replace(/^minecraft:/, '');

const VANILLA: Record<string, string> = {
  overworld: 'Overworld',
  nether: 'Nether',
  the_end: 'The End',
};
export const dimName = (id: string) => VANILLA[shortDim(id)] ?? id;

// vanilla primeiro; extra garante a dimensão onde o jogador está
export const listDimensions = (extra?: string): string[] => {
  const ids = new Set(Object.keys(VANILLA));
  try {
    for (const t of DimensionTypes.getAll()) ids.add(shortDim(t.typeId));
  } catch (e) {
    console.warn('[bs:dim]', e);
  }
  if (extra) ids.add(shortDim(extra));
  return [...ids];
};

// undefined se o addon dono da dimensão foi removido
export const findDimension = (id: string): Dimension | undefined => {
  try {
    return world.getDimension(id);
  } catch {
    return undefined;
  }
};

export const coords = (c: Saved) =>
  c.pos ? `${c.pos.x} ${c.pos.y} ${c.pos.z} (${c.dim ?? 'overworld'})` : '';

const stepText = (s: Step) => {
  const tags = [
    s.delay ? `+${s.delay}s` : '',
    s.dependent ? 'dep' : '',
    s.timeout ? `wait ${s.timeout}s` : '',
    (s.repeat ?? 1) > 1 ? `x${s.repeat}` : '',
  ]
    .filter(Boolean)
    .join(', ');
  return `/${s.cmd}${tags ? ` (${tags})` : ''}`;
};

export const describe = (c: Saved) =>
  c.kind === 'teleport'
    ? `Teleport: ${coords(c)}`
    : getSteps(c)
        .map((s, i) => `§l${i + 1}.§r ${stepText(s)}`)
        .join('\n');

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

// envia a todos os alvos (ignora quem saiu)
const send = (targets: Player[], message: string | RawMessage) => {
  for (const t of targets) {
    try {
      t.sendMessage(message);
    } catch {
      // jogador saiu
    }
  }
};

// aviso de execução: pode ser desligado por comando
const notify = (c: Saved, targets: Player[], fallback: string) => {
  if (c.feedback === false) return;
  if (!c.successMessage) {
    send(targets, { translate: fallback, with: [c.name] });
    return;
  }
  for (const t of targets) {
    try {
      t.sendMessage(c.successMessage.replaceAll('{player}', t.name));
    } catch {
      // jogador saiu
    }
  }
};

// erros são sempre enviados; step 0 = falha fora de uma etapa
const reportError = (
  c: Saved,
  targets: Player[],
  step: number,
  cmd: string,
  reason: string | RawMessage,
) => {
  console.warn(
    `[bs:run] ${c.name}: step ${step} /${cmd}: ${JSON.stringify(reason)}`,
  );
  if (c.errorMessage) send(targets, `§c${c.errorMessage}`);
  if (step > 0) {
    send(targets, {
      translate: 'menu.step_error',
      with: [String(step), cmd],
    });
  }
  send(
    targets,
    typeof reason === 'string' ? `§7${reason}` : { rawtext: [reason] },
  );
};

// {player} {x} {y} {z} {dim}
const fill = (cmd: string, p: Player) => {
  const at = p.location;
  const values: Record<string, string> = {
    player: p.name.includes(' ') ? `"${p.name}"` : p.name,
    x: String(Math.floor(at.x)),
    y: String(Math.floor(at.y)),
    z: String(Math.floor(at.z)),
    dim: p.dimension.id.replace('minecraft:', ''),
  };
  return cmd.replace(/\{(player|x|y|z|dim)\}/g, (_, k: string) => values[k]);
};

// undefined = sucesso; senão, o motivo da falha
const tryRun = (
  cmd: string,
  targets: Player[],
  dim: Dimension,
): string | RawMessage | undefined => {
  try {
    let ok = true;
    if (targets.length) {
      for (const t of targets) {
        if (t.runCommand(fill(cmd, t)).successCount === 0) ok = false;
      }
    } else {
      ok = dim.runCommand(cmd).successCount > 0;
    }
    return ok ? undefined : { translate: 'menu.no_effect' };
  } catch (e) {
    // texto do próprio jogo (comando inexistente, erro de sintaxe...)
    return e instanceof Error ? e.message : String(e);
  }
};

// execuções em andamento, para o /bs:stop
interface Run {
  name: string;
  owner?: string; // id de quem iniciou
  cancelled: boolean;
}
const running = new Set<Run>();

// retorna quantas execuções foram interrompidas
export function stopRuns(name?: string, owner?: string): number {
  let count = 0;
  for (const run of running) {
    if (name && run.name.toLowerCase() !== name.toLowerCase()) continue;
    if (owner && run.owner !== owner) continue;
    run.cancelled = true;
    running.delete(run);
    count++;
  }
  return count;
}

// repete a etapa; cada repetição tenta até funcionar ou estourar o tempo
function runStep(
  s: Step,
  run: Run,
  targets: Player[],
  dim: Dimension,
  done: (error?: string | RawMessage) => void,
) {
  const limit = Math.round((s.timeout ?? 0) * 20);
  let left = s.repeat ?? 1;
  let started = system.currentTick;

  const attempt = () => {
    if (run.cancelled) return;
    const error = tryRun(s.cmd, targets, dim);
    if (error) {
      if (system.currentTick - started >= limit) return done(error);
      system.runTimeout(attempt, 5);
      return;
    }
    if (--left <= 0) return done();
    const wait = Math.max(1, Math.round((s.interval ?? 0) * 20));
    system.runTimeout(() => {
      started = system.currentTick;
      attempt();
    }, wait);
  };
  attempt();
}

function runSteps(c: Saved, targets: Player[], dim: Dimension, owner?: string) {
  const steps = getSteps(c);
  const run: Run = { name: c.name, owner, cancelled: false };
  running.add(run);
  let pending = steps.length;
  let failed = false;

  // chamado uma vez por etapa; a última envia o aviso de sucesso
  const finish = (i: number, error?: string | RawMessage) => {
    if (error) {
      failed = true;
      reportError(c, targets, i + 1, steps[i].cmd, error);
    }
    if (--pending > 0) return;
    running.delete(run);
    if (!failed) notify(c, targets, 'menu.executed');
  };

  if (c.chain) {
    // sequencial: atraso conta a partir da etapa anterior
    let prevOk = true;
    const next = (i: number) => {
      if (i >= steps.length) return;
      const s = steps[i];

      // dependente: pula (sem esperar) se a anterior não teve sucesso
      if (i > 0 && s.dependent && !prevOk) {
        failed = true;
        send(targets, {
          translate: 'menu.step_skipped',
          with: [String(i + 1)],
        });
        finish(i);
        next(i + 1);
        return;
      }

      later(() => {
        runStep(s, run, targets, dim, (error) => {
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
    later(() => runStep(s, run, targets, dim, (e) => finish(i, e)), s.delay);
  });
}

// targets: jogadores que recebem o teleporte / executam o comando
// dim: dimensão usada quando não há alvo (command block)
export function execute(
  c: Saved,
  targets: Player[],
  dim: Dimension,
  owner?: string,
): boolean {
  try {
    if (c.kind === 'teleport') {
      if (!c.pos || !targets.length) return false;
      const dimension = findDimension(c.dim ?? 'overworld');
      if (!dimension) {
        send(targets, {
          translate: 'menu.dim_missing',
          with: [c.dim ?? ''],
        });
        return false;
      }
      for (const t of targets) t.teleport(c.pos, { dimension });
      notify(c, targets, 'menu.teleported');
      return true;
    }

    if (!getSteps(c).length) return false;
    runSteps(c, targets, dim, owner);
    return true;
  } catch (e) {
    reportError(c, targets, 0, c.name, String(e));
    return false;
  }
}

// ---------- permissão e cooldown ----------
const readyAt = new Map<string, number>(); // comando:jogador -> tick
export function trigger(
  c: Saved,
  caller: Player | undefined,
  targets: Player[],
  dim: Dimension,
): boolean {
  if (caller) {
    const allowed = isAdmin(caller) || (!isAdminLock() && !c.adminOnly);
    if (!allowed) {
      caller.sendMessage({ translate: 'menu.no_permission' });
      return false;
    }
    const key = `${c.name}:${caller.id}`;
    const left = (readyAt.get(key) ?? 0) - system.currentTick;
    if (c.cooldown && left > 0) {
      caller.sendMessage({
        translate: 'menu.cooldown',
        with: [String(Math.ceil(left / 20))],
      });
      return false;
    }
    if (c.cooldown) readyAt.set(key, system.currentTick + c.cooldown * 20);
  }
  return execute(c, targets, dim, caller?.id);
}
