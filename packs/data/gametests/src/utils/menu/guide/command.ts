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
  ObservableBoolean,
  ObservableNumber,
  ObservableString,
} from '@minecraft/server-ui';

// ---------- permissão ----------
const isAdmin = (p: Player) =>
  p.playerPermissionLevel === PlayerPermissionLevel.Operator;
// alternativa por tag: const isAdmin = (p: Player) => p.hasTag('bs_admin');

// ---------- dados ----------
const STORE_KEY = 'bs:custom_commands';

interface Saved {
  name: string;
  kind: 'command' | 'teleport';
  command?: string; // vários comandos separados por ";"
  pos?: { x: number; y: number; z: number };
  dim?: string;
  allowBlock?: boolean; // padrão: permitido (só false bloqueia)
  category?: string; // só organização, não altera o comando
}

const blockAllowed = (c: Saved) => c.allowBlock !== false;

const loadAll = (): Saved[] => {
  try {
    return JSON.parse(String(world.getDynamicProperty(STORE_KEY) ?? '[]'));
  } catch {
    return [];
  }
};
const saveAll = (list: Saved[]) =>
  world.setDynamicProperty(STORE_KEY, JSON.stringify(list));

const upsert = (entry: Saved) => {
  const list = loadAll().filter(
    (c) => c.name.toLowerCase() !== entry.name.toLowerCase(),
  );
  list.push(entry);
  saveAll(list);
};

// nomes sem espaço, para funcionarem como argumento do comando
const cleanName = (s: string) => s.trim().replace(/\s+/g, '_');

const DIMENSIONS = [
  { label: 'Overworld', value: 0 },
  { label: 'Nether', value: 1 },
  { label: 'The End', value: 2 },
];
const DIM_IDS = ['overworld', 'nether', 'the_end'];
const dimIndex = (id: string) =>
  Math.max(0, DIM_IDS.indexOf(id.replace('minecraft:', '')));

const coords = (c: Saved) =>
  c.pos ? `${c.pos.x} ${c.pos.y} ${c.pos.z} (${c.dim ?? 'overworld'})` : '';

const describe = (c: Saved) =>
  c.kind === 'teleport'
    ? `Teleport: ${coords(c)}`
    : `Commands: ${(c.command ?? '')
        .split(';')
        .map((s) => '/' + s.trim().replace(/^\//, ''))
        .join('  ')}`;

const usage = (c: Saved) => `/bs:run ${c.name} @p`;

// ---------- execução ----------
// targets: jogadores que recebem o teleporte / executam o comando
// dim: dimensão usada quando não há alvo (command block)
function execute(c: Saved, targets: Player[], dim: Dimension): boolean {
  try {
    if (c.kind === 'teleport') {
      if (!c.pos || !targets.length) return false;
      const dimension = world.getDimension(c.dim ?? 'overworld');
      for (const t of targets) {
        t.teleport(c.pos, { dimension });
        t.sendMessage({ translate: 'menu.teleported', with: [c.name] });
      }
      return true;
    }

    const cmds = (c.command ?? '')
      .split(';')
      .map((s) => s.trim().replace(/^\//, ''))
      .filter(Boolean);

    for (const cmd of cmds) {
      if (targets.length) for (const t of targets) t.runCommand(cmd);
      else dim.runCommand(cmd);
    }
    return true;
  } catch (e) {
    for (const t of targets) {
      t.sendMessage({ translate: 'menu.error', with: [String(e)] });
    }
    console.error('[bs:run]', e);
    return false;
  }
}

const parsePos = (text: string) => {
  const n = text
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (n.length !== 3 || n.some((v) => !Number.isFinite(v))) return undefined;
  return { x: n[0], y: n[1], z: n[2] };
};

// fecha o form atual e abre o próximo no tick seguinte
const open = (form: CustomForm, next: () => void) => {
  form.close();
  system.run(next);
};

const fail = (e: unknown) => console.error('[bs:menu]', e);

// ---------- menu principal ----------
function showMain(player: Player) {
  const form = new CustomForm(player, { translate: 'menu.title' });

  form
    .closeButton()
    .button({ translate: 'menu.areas' }, () =>
      open(form, () => showAreas(player)),
    )
    .button({ translate: 'menu.list' }, () =>
      open(form, () => showList(player)),
    );

  if (isAdmin(player)) {
    form
      .spacer()
      .divider()
      .button({ translate: 'menu.create_command' }, () =>
        open(form, () => showCreateCommand(player)),
      )
      .button({ translate: 'menu.create_teleport' }, () =>
        open(form, () => showCreateTeleport(player)),
      );
  }

  form.show().catch(fail);
}

// ---------- áreas salvas, agrupadas por categoria ----------
function showAreas(player: Player) {
  const areas = loadAll().filter((c) => c.kind === 'teleport');
  const form = new CustomForm(player, { translate: 'menu.areas_title' });
  form.closeButton();

  if (!areas.length) form.label({ translate: 'menu.no_areas' });

  // agrupa por categoria (vazia = sem categoria, vai por último)
  const groups = new Map<string, Saved[]>();
  for (const a of areas) {
    const key = (a.category ?? '').trim();
    groups.set(key, [...(groups.get(key) ?? []), a]);
  }
  const keys = [...groups.keys()].sort((a, b) => {
    if (a === '') return 1;
    if (b === '') return -1;
    return a.localeCompare(b);
  });

  for (const key of keys) {
    if (key) form.label(`§l§e${key}`);
    else form.label({ translate: 'menu.no_category' });
    form.divider();

    for (const a of groups.get(key) ?? []) {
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

// ---------- lista de todos os comandos ----------
function showList(player: Player) {
  const list = loadAll();
  const form = new CustomForm(player, { translate: 'menu.list_title' });
  form.closeButton();

  if (!list.length) form.label({ translate: 'menu.empty' });

  for (const c of list) {
    form
      .label(`§l${c.name}§r\n§7${describe(c)}`)
      .button({ translate: 'menu.open' }, () =>
        open(form, () => showDetail(player, c, 'list')),
      )
      .divider();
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
    .label(describe(c))
    .label(`§8${usage(c)}`);

  if (c.category?.trim()) {
    form.label({ translate: 'menu.category_label', with: [c.category.trim()] });
  }

  form
    .label({ translate: blockAllowed(c) ? 'menu.block_on' : 'menu.block_off' })
    .spacer()
    .button({ translate: 'menu.run' }, () => {
      form.close();
      execute(c, [player], player.dimension);
    });

  if (isAdmin(player)) {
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

// ---------- criar comando ----------
function showCreateCommand(player: Player) {
  const name = new ObservableString('', { clientWritable: true });
  const cmd = new ObservableString('', { clientWritable: true });
  const allowBlock = new ObservableBoolean(true, { clientWritable: true });
  const form = new CustomForm(player, { translate: 'menu.create_command' });

  form
    .closeButton()
    .textField({ translate: 'menu.field_name' }, name)
    .textField({ translate: 'menu.field_commands' }, cmd, {
      description: { translate: 'menu.field_commands_desc' },
    })
    .toggle({ translate: 'menu.allow_block' }, allowBlock, {
      description: { translate: 'menu.allow_block_desc' },
    })
    .spacer()
    .button({ translate: 'menu.save' }, () => {
      const finalName = cleanName(name.getData());
      if (!finalName || !cmd.getData().trim()) {
        player.sendMessage({ translate: 'menu.invalid' });
        return;
      }
      upsert({
        name: finalName,
        kind: 'command',
        command: cmd.getData().trim(),
        allowBlock: allowBlock.getData(),
      });
      player.sendMessage({ translate: 'menu.saved', with: [finalName] });
      open(form, () => showMain(player));
    })
    .button({ translate: 'menu.back' }, () =>
      open(form, () => showMain(player)),
    )
    .show()
    .catch(fail);
}

// ---------- criar teleporte ----------
function showCreateTeleport(player: Player) {
  const { x, y, z } = player.location;
  const name = new ObservableString('', { clientWritable: true });
  const category = new ObservableString('', { clientWritable: true });
  // campo já preenchido com a posição atual do jogador
  const location = new ObservableString(
    `${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)}`,
    { clientWritable: true },
  );
  const dim = new ObservableNumber(dimIndex(player.dimension.id), {
    clientWritable: true,
  });
  const allowBlock = new ObservableBoolean(true, { clientWritable: true });
  const form = new CustomForm(player, { translate: 'menu.create_teleport' });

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
    .spacer()
    .button({ translate: 'menu.save' }, () => {
      const finalName = cleanName(name.getData());
      const pos = parsePos(location.getData());
      if (!finalName || !pos) {
        player.sendMessage({ translate: 'menu.invalid' });
        return;
      }
      upsert({
        name: finalName,
        kind: 'teleport',
        pos,
        dim: DIM_IDS[dim.getData()] ?? 'overworld',
        allowBlock: allowBlock.getData(),
        category: category.getData().trim() || undefined,
      });
      player.sendMessage({ translate: 'menu.saved', with: [finalName] });
      open(form, () => showMain(player));
    })
    .button({ translate: 'menu.back' }, () =>
      open(form, () => showMain(player)),
    )
    .show()
    .catch(fail);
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
