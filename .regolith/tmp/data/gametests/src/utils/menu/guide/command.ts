import {
  system,
  world,
  Player,
  Dimension,
  CommandPermissionLevel,
  CustomCommandParamType,
  CustomCommandStatus,
  PlayerPermissionLevel,
} from '@minecraft/server';
import {
  CustomForm,
  DataDrivenScreenClosedReason,
  MessageBox,
  ObservableBoolean,
  ObservableNumber,
  ObservableString,
} from '@minecraft/server-ui';
import {
  Saved,
  Step,
  DIMENSIONS,
  DIM_IDS,
  blockAllowed,
  cleanName,
  coords,
  describe,
  dimIndex,
  escapeCommand,
  execute,
  findByItem,
  getSteps,
  itemExists,
  loadAll,
  normalizeItem,
  parsePos,
  saveAll,
  splitCommands,
  upsert,
  usage,
} from './logic';

// ---------- permissão ----------
const isAdmin = (p: Player) =>
  p.playerPermissionLevel === PlayerPermissionLevel.Operator;
// alternativa por tag: const isAdmin = (p: Player) => p.hasTag('bs_admin');

// fecha o form atual e abre o próximo no tick seguinte
const open = (form: CustomForm, next: () => void) => {
  form.close();
  system.run(next);
};

const fail = (e: unknown) => console.error('[bs:menu]', e);
const cw = { clientWritable: true };

// mostra o form; se o jogador fechar (X / ESC), chama onClose
const show = (form: CustomForm, onClose?: () => void) =>
  form
    .show()
    .then((reason) => {
      if (reason === DataDrivenScreenClosedReason.ClientClosed && onClose) {
        system.runTimeout(onClose, 5);
      }
    })
    .catch(fail);

// pergunta se quer salvar; fechar a pergunta volta para a edição
function askSave(
  player: Player,
  save: () => void,
  discard: () => void,
  resume: () => void,
) {
  new MessageBox(player, { translate: 'menu.confirm_title' })
    .body({ translate: 'menu.confirm_body' })
    .button1({ translate: 'menu.save' })
    .button2({ translate: 'menu.discard' })
    .show()
    .then((r) => {
      if (r.selection === 0) system.run(save);
      else if (r.selection === 1) system.run(discard);
      else system.runTimeout(resume, 5);
    })
    .catch(fail);
}

// agrupa por categoria (vazia = sem categoria, vai por último)
const byCategory = (list: Saved[]): [string, Saved[]][] => {
  const groups = new Map<string, Saved[]>();
  for (const c of list) {
    const key = (c.category ?? '').trim();
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  return [...groups].sort(([a], [b]) => {
    if (a === '') return 1;
    if (b === '') return -1;
    return a.localeCompare(b);
  });
};

const categoryHeader = (form: CustomForm, key: string) => {
  if (key) form.label(`§l§e${key}`);
  else form.label({ translate: 'menu.no_category' });
  form.divider();
};

// ---------- menu principal ----------
function showMain(player: Player) {
  const form = new CustomForm(player, { translate: 'menu.title' });

  form
    .closeButton()
    .button({ translate: 'menu.list' }, () =>
      open(form, () => showList(player)),
    )
    .button({ translate: 'menu.areas' }, () =>
      open(form, () => showAreas(player)),
    );

  if (isAdmin(player)) {
    form
      .spacer()
      .divider()
      .button({ translate: 'menu.create_command' }, () => {
        drafts.delete(player.id);
        open(form, () => showBuilder(player));
      })
      .button({ translate: 'menu.create_teleport' }, () =>
        open(form, () => showCreateTeleport(player)),
      );
  }

  form.show().catch(fail);
}

// ---------- teletransportes salvos, agrupados por categoria ----------
function showAreas(player: Player) {
  const areas = loadAll().filter((c) => c.kind === 'teleport');
  const form = new CustomForm(player, { translate: 'menu.areas_title' });
  form.closeButton().spacer();

  if (!areas.length) form.label({ translate: 'menu.no_areas' });

  for (const [key, items] of byCategory(areas)) {
    categoryHeader(form, key);

    for (const a of items) {
      form
        .label(`§l${a.name}§r\n§7${coords(a)}\n§8${usage(a)}`)
        .button({ translate: 'menu.teleport_here' }, () => {
          form.close();
          execute(a, [player], player.dimension);
        })
        .button({ translate: 'menu.open' }, () =>
          open(form, () => showDetail(player, a, 'areas')),
        )
        .spacer();
    }
  }

  form
    .button({ translate: 'menu.back' }, () =>
      open(form, () => showMain(player)),
    )
    .show()
    .catch(fail);
}

// ---------- lista de comandos (sem teletransportes) ----------
function showList(player: Player) {
  const list = loadAll().filter((c) => c.kind === 'command');
  const form = new CustomForm(player, { translate: 'menu.list_title' });
  form.closeButton().spacer();

  if (!list.length) form.label({ translate: 'menu.empty' });

  for (const [key, items] of byCategory(list)) {
    categoryHeader(form, key);

    for (const c of items) {
      form
        .label(`§l${c.name}§r\n§7${describe(c)}`)
        .button({ translate: 'menu.open' }, () =>
          open(form, () => showDetail(player, c, 'list')),
        )
        .spacer();
    }
  }

  form
    .button({ translate: 'menu.back' }, () =>
      open(form, () => showMain(player)),
    )
    .show()
    .catch(fail);
}

// ---------- detalhe ----------
function showDetail(player: Player, c: Saved, from: 'list' | 'areas') {
  const back = () => (from === 'areas' ? showAreas(player) : showList(player));
  const form = new CustomForm(player, c.name);

  form
    .closeButton()
    .spacer()
    .label(describe(c))
    .label(`§8${usage(c)}`);

  if (c.kind === 'command') {
    form.label({ translate: c.chain ? 'menu.chain_on' : 'menu.chain_off' });
  }
  if (c.category?.trim()) {
    form.label({ translate: 'menu.category_label', with: [c.category.trim()] });
  }

  if (c.item) form.label({ translate: 'menu.item_label', with: [c.item] });
  form.label({
    translate: c.feedback === false ? 'menu.feedback_off' : 'menu.feedback_on',
  });

  form
    .label({ translate: blockAllowed(c) ? 'menu.block_on' : 'menu.block_off' })
    .spacer()
    .button({ translate: 'menu.run' }, () => {
      form.close();
      execute(c, [player], player.dimension);
    });

  if (isAdmin(player)) {
    if (c.kind === 'command') {
      form.button({ translate: 'menu.edit' }, () => {
        drafts.set(player.id, newDraft(c));
        open(form, () => showBuilder(player));
      });
    }
    form.button({ translate: 'menu.delete_one' }, () => {
      saveAll(loadAll().filter((s) => s.name !== c.name));
      player.sendMessage({ translate: 'menu.deleted', with: [c.name] });
      open(form, back);
    });
  }

  form
    .button({ translate: 'menu.back' }, () => open(form, back))
    .show()
    .catch(fail);
}

// ---------- criar / editar comando (várias etapas) ----------
interface Draft {
  name: string;
  category: string;
  chain: boolean;
  allowBlock: boolean;
  feedback: boolean;
  errorMessage: string;
  item: string;
  steps: Step[];
  original?: string; // nome antes da edição
  initial: string; // estado ao abrir, para saber se houve mudança
}
const drafts = new Map<string, Draft>();

const emptyStep = (): Step => ({
  cmd: '',
  delay: 0,
  timeout: 0,
  dependent: false,
});

// etapas preenchidas, sem "/" e sem caixas vazias
const filledSteps = (d: Draft): Step[] =>
  d.steps
    // "a; b" numa caixa vira duas etapas
    .flatMap((s) =>
      splitCommands(s.cmd).map((cmd, n) => ({
        ...s,
        cmd,
        delay: n === 0 ? s.delay : 0,
      })),
    )
    .map((s, i) => (i === 0 ? { ...s, dependent: false } : s));

const draftState = (d: Draft) =>
  JSON.stringify([
    d.name.trim(),
    d.category.trim(),
    d.chain,
    d.allowBlock,
    d.feedback,
    d.errorMessage.trim(),
    d.item.trim(),
    filledSteps(d),
  ]);

// sem argumento: comando novo, já com uma caixa vazia
function newDraft(c?: Saved): Draft {
  const steps = c ? getSteps(c) : [];
  const d: Draft = {
    name: c?.name ?? '',
    category: c?.category ?? '',
    chain: c?.chain === true,
    allowBlock: c ? blockAllowed(c) : true,
    feedback: c?.feedback !== false,
    errorMessage: c?.errorMessage ?? '',
    item: c?.item ?? '',
    steps: steps.length
      ? steps.map((s) => ({ ...s, cmd: escapeCommand(s.cmd) }))
      : [emptyStep()],
    original: c?.name,
    initial: '',
  };
  d.initial = draftState(d);
  return d;
}

const getDraft = (p: Player): Draft => {
  let d = drafts.get(p.id);
  if (!d) {
    d = newDraft();
    drafts.set(p.id, d);
  }
  return d;
};

// false se faltar nome ou etapa (o rascunho é mantido)
function saveDraft(player: Player, d: Draft): boolean {
  const finalName = cleanName(d.name);
  const steps = filledSteps(d);
  if (!finalName) {
    player.sendMessage({ translate: 'menu.invalid' });
    return false;
  }
  if (!steps.length) {
    player.sendMessage({ translate: 'menu.need_step' });
    return false;
  }
  const item = normalizeItem(d.item);
  if (item) {
    if (!itemExists(item)) {
      player.sendMessage({ translate: 'menu.item_invalid', with: [item] });
      return false;
    }
    const owner = findByItem(item);
    const own = [d.original, finalName].map((n) => n?.toLowerCase());
    if (owner && !own.includes(owner.name.toLowerCase())) {
      player.sendMessage({ translate: 'menu.item_used', with: [owner.name] });
      return false;
    }
  }
  if (d.original) saveAll(loadAll().filter((c) => c.name !== d.original));
  upsert({
    name: finalName,
    kind: 'command',
    steps,
    chain: d.chain,
    allowBlock: d.allowBlock,
    category: d.category.trim() || undefined,
    feedback: d.feedback,
    errorMessage: d.errorMessage.trim() || undefined,
    item: item || undefined,
  });
  drafts.delete(player.id);
  player.sendMessage({ translate: 'menu.saved', with: [finalName] });
  return true;
}

// jogador fechou o editor
function closeDraft(player: Player) {
  const d = getDraft(player);
  if (draftState(d) === d.initial) {
    drafts.delete(player.id);
    return;
  }
  askSave(
    player,
    () => {
      if (!saveDraft(player, d))
        system.runTimeout(() => showBuilder(player), 5);
    },
    () => drafts.delete(player.id),
    () => showBuilder(player),
  );
}

function showBuilder(player: Player) {
  const d = getDraft(player);
  const name = new ObservableString(d.name, cw);
  const category = new ObservableString(d.category, cw);
  const chain = new ObservableBoolean(d.chain, cw);
  const allow = new ObservableBoolean(d.allowBlock, cw);
  const feedback = new ObservableBoolean(d.feedback, cw);
  const errorMessage = new ObservableString(d.errorMessage, cw);
  const item = new ObservableString(d.item, cw);
  const boxes = d.steps.map((s) => new ObservableString(s.cmd, cw));

  // guarda os campos no rascunho antes de sair desta tela
  const sync = () => {
    d.name = name.getData();
    d.category = category.getData();
    d.chain = chain.getData();
    d.allowBlock = allow.getData();
    d.feedback = feedback.getData();
    d.errorMessage = errorMessage.getData();
    d.item = item.getData();
    boxes.forEach((box, i) => (d.steps[i].cmd = box.getData()));
  };

  const form = new CustomForm(player, { translate: 'menu.create_command' });
  form
    .closeButton()
    .spacer()
    .textField({ translate: 'menu.field_name' }, name)
    .textField({ translate: 'menu.field_category' }, category, {
      description: { translate: 'menu.field_category_desc' },
    })
    .toggle({ translate: 'menu.field_chain' }, chain, {
      description: { translate: 'menu.field_chain_desc' },
    })
    .toggle({ translate: 'menu.allow_block' }, allow, {
      description: { translate: 'menu.allow_block_desc' },
    })
    .toggle({ translate: 'menu.feedback' }, feedback, {
      description: { translate: 'menu.feedback_desc' },
    })
    .textField({ translate: 'menu.error_message' }, errorMessage, {
      description: { translate: 'menu.error_message_desc' },
    })
    .textField({ translate: 'menu.item' }, item, {
      description: { translate: 'menu.item_desc' },
    })
    .button({ translate: 'menu.item_from_hand' }, () => {
      const held = player
        .getComponent('minecraft:inventory')
        ?.container.getItem(player.selectedSlotIndex);
      if (held) item.setData(held.typeId);
      else player.sendMessage({ translate: 'menu.item_empty_hand' });
    })
    .divider()
    .header({ translate: 'menu.steps_header' });

  // uma caixa de texto por etapa
  d.steps.forEach((s, i) => {
    const tags = [
      s.delay ? `+${s.delay}s` : '',
      s.dependent ? 'dep' : '',
      s.timeout ? `wait ${s.timeout}s` : '',
    ]
      .filter(Boolean)
      .join(' · ');

    form.textField(
      { translate: 'menu.step_box', with: [String(i + 1)] },
      boxes[i],
      tags ? { description: `§7${tags}` } : {},
    );
    form.button(
      { translate: 'menu.step_options', with: [String(i + 1)] },
      () => {
        sync();
        open(form, () => showStepOptions(player, i));
      },
    );
  });

  form
    .spacer()
    .button({ translate: 'menu.add_step' }, () => {
      sync();
      d.steps.push(emptyStep());
      open(form, () => showBuilder(player));
    })
    .divider()

    // ---- ações ----
    .button({ translate: 'menu.save' }, () => {
      sync();
      if (saveDraft(player, d)) open(form, () => showMain(player));
    })
    .button({ translate: 'menu.back' }, () => {
      sync();
      form.close();
      system.run(() => {
        if (draftState(d) === d.initial) {
          drafts.delete(player.id);
          showMain(player);
          return;
        }
        askSave(
          player,
          () => {
            if (saveDraft(player, d)) showMain(player);
            else showBuilder(player);
          },
          () => {
            drafts.delete(player.id);
            showMain(player);
          },
          () => showBuilder(player),
        );
      });
    });

  show(form, () => {
    sync();
    closeDraft(player);
  });
}

// atraso, espera, dependência e ordem de uma etapa
function showStepOptions(player: Player, index: number) {
  const d = getDraft(player);
  const cur = d.steps[index];

  const delay = new ObservableNumber(cur.delay, cw);
  const timeout = new ObservableNumber(cur.timeout ?? 0, cw);
  const dependent = new ObservableBoolean(cur.dependent ?? false, cw);

  const sync = () => {
    cur.delay = delay.getData();
    cur.timeout = timeout.getData();
    cur.dependent = index > 0 && dependent.getData();
  };

  const form = new CustomForm(player, {
    translate: 'menu.step_title',
    with: [String(index + 1)],
  });
  const toBuilder = () => open(form, () => showBuilder(player));
  const move = (to: number) => {
    sync();
    [d.steps[index], d.steps[to]] = [d.steps[to], d.steps[index]];
    d.steps[0].dependent = false; // a primeira etapa não depende de ninguém
    toBuilder();
  };

  form
    .closeButton()
    .spacer()
    .label(`/${cur.cmd.replace(/^\//, '')}`)
    .divider()
    .slider({ translate: 'menu.step_delay' }, delay, 0, 60, {
      step: 0.5,
      description: { translate: 'menu.step_delay_desc' },
    })
    .slider({ translate: 'menu.step_timeout' }, timeout, 0, 60, {
      step: 0.5,
      description: { translate: 'menu.step_timeout_desc' },
    });

  if (index > 0) {
    form.toggle({ translate: 'menu.step_dependent' }, dependent, {
      description: { translate: 'menu.step_dependent_desc' },
    });
  }

  form.divider();
  if (index > 0) {
    form.button({ translate: 'menu.move_up' }, () => move(index - 1));
  }
  if (index < d.steps.length - 1) {
    form.button({ translate: 'menu.move_down' }, () => move(index + 1));
  }
  if (d.steps.length > 1) {
    form.button({ translate: 'menu.remove_step' }, () => {
      d.steps.splice(index, 1);
      d.steps[0].dependent = false;
      toBuilder();
    });
  }
  form.button({ translate: 'menu.back' }, () => {
    sync();
    toBuilder();
  });

  show(form, () => {
    sync();
    closeDraft(player);
  });
}

// ---------- criar teleporte ----------
interface TeleportDraft {
  name: string;
  category: string;
  location: string;
  dim: number;
  allowBlock: boolean;
  feedback: boolean;
}

// draft: valores para reabrir a tela sem perder o que foi digitado
function showCreateTeleport(player: Player, draft?: TeleportDraft) {
  const { x, y, z } = player.location;
  // campo já preenchido com a posição atual do jogador
  const start: TeleportDraft = {
    name: '',
    category: '',
    location: `${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)}`,
    dim: dimIndex(player.dimension.id),
    allowBlock: true,
    feedback: true,
  };
  const init = draft ?? start;
  const name = new ObservableString(init.name, cw);
  const category = new ObservableString(init.category, cw);
  const location = new ObservableString(init.location, cw);
  const dim = new ObservableNumber(init.dim, cw);
  const allowBlock = new ObservableBoolean(init.allowBlock, cw);
  const feedback = new ObservableBoolean(init.feedback, cw);
  const form = new CustomForm(player, { translate: 'menu.create_teleport' });

  const read = (): TeleportDraft => ({
    name: name.getData(),
    category: category.getData(),
    location: location.getData(),
    dim: dim.getData(),
    allowBlock: allowBlock.getData(),
    feedback: feedback.getData(),
  });

  const save = (v: TeleportDraft): boolean => {
    const finalName = cleanName(v.name);
    const pos = parsePos(v.location);
    if (!finalName || !pos) {
      player.sendMessage({ translate: 'menu.invalid' });
      return false;
    }
    upsert({
      name: finalName,
      kind: 'teleport',
      pos,
      dim: DIM_IDS[v.dim] ?? 'overworld',
      allowBlock: v.allowBlock,
      feedback: v.feedback,
      category: v.category.trim() || undefined,
    });
    player.sendMessage({ translate: 'menu.saved', with: [finalName] });
    return true;
  };

  // só pergunta se o jogador digitou um nome ou uma categoria
  const worthAsking = (v: TeleportDraft) =>
    v.name.trim() !== '' || v.category.trim() !== '';

  const confirm = (v: TeleportDraft, after: () => void) =>
    askSave(
      player,
      () => {
        if (save(v)) after();
        else system.runTimeout(() => showCreateTeleport(player, v), 5);
      },
      after,
      () => showCreateTeleport(player, v),
    );

  form
    .closeButton()
    .textField({ translate: 'menu.field_name' }, name)
    .textField({ translate: 'menu.field_category' }, category, {
      description: { translate: 'menu.field_category_desc' },
    })
    .textField({ translate: 'menu.field_location' }, location, {
      description: { translate: 'menu.field_location_desc' },
    })
    .dropdown({ translate: 'menu.field_dimension' }, dim, DIMENSIONS)
    .toggle({ translate: 'menu.allow_block' }, allowBlock, {
      description: { translate: 'menu.allow_block_desc' },
    })
    .toggle({ translate: 'menu.feedback' }, feedback)
    .spacer()
    .button({ translate: 'menu.save' }, () => {
      if (save(read())) open(form, () => showMain(player));
    })
    .button({ translate: 'menu.back' }, () => {
      const v = read();
      open(form, () => {
        if (worthAsking(v)) confirm(v, () => showMain(player));
        else showMain(player);
      });
    });

  show(form, () => {
    const v = read();
    if (worthAsking(v)) confirm(v, () => {});
  });
}

// ---------- comandos do chat / command block ----------
system.beforeEvents.startup.subscribe(({ customCommandRegistry }) => {
  customCommandRegistry.registerCommand(
    {
      name: 'bs:menu',
      description: 'Open the menu',
      permissionLevel: CommandPermissionLevel.Any,
      cheatsRequired: true,
    },
    (origin) => {
      const player = origin.sourceEntity;
      if (!(player instanceof Player)) {
        return {
          status: CustomCommandStatus.Failure,
          message: 'Players only.',
        };
      }
      // atraso para o chat fechar antes do form abrir
      system.runTimeout(() => showMain(player), 10);
      return { status: CustomCommandStatus.Success };
    },
  );

  // /bs:run <nome> [alvo]  — funciona no chat e em command block
  customCommandRegistry.registerCommand(
    {
      name: 'bs:run',
      description: 'Run a saved command or teleport',
      permissionLevel: CommandPermissionLevel.Any,
      cheatsRequired: true,
      mandatoryParameters: [
        { name: 'name', type: CustomCommandParamType.String },
      ],
      optionalParameters: [
        { name: 'target', type: CustomCommandParamType.PlayerSelector },
      ],
    },
    (origin, name: string, target?: Player[]) => {
      const found = loadAll().find(
        (c) => c.name.toLowerCase() === name.toLowerCase(),
      );
      if (!found) {
        return { status: CustomCommandStatus.Failure, message: 'Not found.' };
      }

      const caller = origin.sourceEntity ?? origin.initiator;
      const isPlayer = caller instanceof Player;

      // sem jogador (command block, console): só se a entrada permitir
      if (!isPlayer && !blockAllowed(found)) {
        return {
          status: CustomCommandStatus.Failure,
          message: 'This command is not allowed from command blocks.',
        };
      }

      const targets: Player[] = target?.length
        ? target
        : isPlayer
          ? [caller as Player]
          : [];

      if (found.kind === 'teleport' && !targets.length) {
        return {
          status: CustomCommandStatus.Failure,
          message: 'Specify a target, e.g. /bs:run ' + found.name + ' @p',
        };
      }

      const dim: Dimension =
        origin.sourceBlock?.dimension ??
        origin.sourceEntity?.dimension ??
        world.getDimension('overworld');

      system.run(() => execute(found, targets, dim));
      return { status: CustomCommandStatus.Success };
    },
  );
});

// ---------- item associado ----------
const lastUse = new Map<string, number>();

world.afterEvents.itemUse.subscribe(({ source, itemStack }) => {
  const found = findByItem(itemStack.typeId);
  if (!found) return;
  // evita repetição enquanto o botão fica pressionado
  if (system.currentTick - (lastUse.get(source.id) ?? -10) < 10) return;
  lastUse.set(source.id, system.currentTick);
  execute(found, [source], source.dimension);
});
