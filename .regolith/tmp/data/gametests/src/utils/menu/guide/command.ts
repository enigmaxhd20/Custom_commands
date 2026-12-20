import {
  system,
  world,
  Player,
  CommandPermissionLevel,
  CustomCommandParamType,
  CustomCommandStatus,
} from '@minecraft/server';
import {
  CustomForm,
  ObservableNumber,
  ObservableString,
} from '@minecraft/server-ui';

// ---------- permissão ----------
const isAdmin = (p: Player) =>
  p.commandPermissionLevel >= CommandPermissionLevel.GameDirectors;
// alternativa por tag: const isAdmin = (p: Player) => p.hasTag('bs_admin');

// ---------- dados ----------
const STORE_KEY = 'bs:custom_commands';

interface Saved {
  name: string;
  kind: 'command' | 'teleport';
  command?: string; // vários comandos separados por ";"
  pos?: { x: number; y: number; z: number };
  dim?: string;
}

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

const describe = (c: Saved) =>
  c.kind === 'teleport' && c.pos
    ? `Teleport: ${c.pos.x} ${c.pos.y} ${c.pos.z} (${c.dim ?? 'overworld'})`
    : `Commands: ${(c.command ?? '')
        .split(';')
        .map((s) => '/' + s.trim().replace(/^\//, ''))
        .join('  ')}`;

// ---------- execução ----------
function execute(player: Player, c: Saved) {
  try {
    if (c.kind === 'teleport' && c.pos) {
      player.teleport(c.pos, {
        dimension: world.getDimension(c.dim ?? 'overworld'),
      });
      player.sendMessage({ translate: 'menu.teleported', with: [c.name] });
      return;
    }
    for (const cmd of (c.command ?? '').split(';')) {
      const clean = cmd.trim().replace(/^\//, '');
      if (clean) player.runCommand(clean);
    }
  } catch (e) {
    player.sendMessage({ translate: 'menu.error', with: [String(e)] });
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

const DIMENSIONS = [
  { label: 'Overworld', value: 0 },
  { label: 'Nether', value: 1 },
  { label: 'The End', value: 2 },
];
const DIM_IDS = ['overworld', 'nether', 'the_end'];
const dimIndex = (id: string) =>
  Math.max(0, DIM_IDS.indexOf(id.replace('minecraft:', '')));

// navegação: abre o próximo form no tick seguinte
const go = (fn: () => void) => system.run(fn);

// ---------- menu principal ----------
function showMain(player: Player) {
  const list = loadAll();
  let form = new CustomForm(player, { translate: 'menu.title' })
    .closeButton()
    .button({ translate: 'menu.list' }, () => go(() => showList(player)))
    .spacer();

  if (list.length) {
    form = form.label({ translate: 'menu.quick_run' }).divider();
    for (const c of list) form = form.button(c.name, () => execute(player, c));
  } else {
    form = form.label({ translate: 'menu.empty' });
  }

  if (isAdmin(player)) {
    form = form
      .spacer()
      .divider()
      .button({ translate: 'menu.create_command' }, () =>
        go(() => showCreateCommand(player)),
      )
      .button({ translate: 'menu.create_teleport' }, () =>
        go(() => showCreateTeleport(player)),
      );
  }

  form.show().catch((e) => console.error(e));
}

// ---------- lista visível ----------
function showList(player: Player) {
  const list = loadAll();
  let form = new CustomForm(player, {
    translate: 'menu.list_title',
  }).closeButton();

  if (!list.length) form = form.label({ translate: 'menu.empty' });

  for (const c of list) {
    form = form
      .label(`§l${c.name}§r\n§7${describe(c)}`)
      .button({ translate: 'menu.open' }, () => go(() => showDetail(player, c)))
      .divider();
  }

  form
    .button({ translate: 'menu.back' }, () => go(() => showMain(player)))
    .show()
    .catch((e) => console.error(e));
}

// ---------- detalhe ----------
function showDetail(player: Player, c: Saved) {
  let form = new CustomForm(player, c.name)
    .closeButton()
    .label(describe(c))
    .spacer()
    .button({ translate: 'menu.run' }, () => execute(player, c));

  if (isAdmin(player)) {
    form = form.button({ translate: 'menu.delete_one' }, () => {
      saveAll(loadAll().filter((s) => s.name !== c.name));
      player.sendMessage({ translate: 'menu.deleted', with: [c.name] });
      go(() => showList(player));
    });
  }

  form
    .button({ translate: 'menu.back' }, () => go(() => showList(player)))
    .show()
    .catch((e) => console.error(e));
}

// ---------- criar comando ----------
function showCreateCommand(player: Player) {
  const name = new ObservableString('', { clientWritable: true });
  const cmd = new ObservableString('', { clientWritable: true });

  new CustomForm(player, { translate: 'menu.create_command' })
    .closeButton()
    .textField({ translate: 'menu.field_name' }, name)
    .textField({ translate: 'menu.field_commands' }, cmd, {
      description: { translate: 'menu.field_commands_desc' },
    })
    .spacer()
    .button({ translate: 'menu.save' }, () => {
      if (!name.getData().trim() || !cmd.getData().trim()) {
        player.sendMessage({ translate: 'menu.invalid' });
        return;
      }
      upsert({
        name: name.getData().trim(),
        kind: 'command',
        command: cmd.getData().trim(),
      });
      player.sendMessage({ translate: 'menu.saved', with: [name.getData()] });
      go(() => showMain(player));
    })
    .show()
    .catch((e) => console.error(e));
}

// ---------- criar teleporte ----------
function showCreateTeleport(player: Player) {
  const { x, y, z } = player.location;
  const name = new ObservableString('', { clientWritable: true });
  // campo já preenchido com a posição atual do jogador
  const location = new ObservableString(
    `${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)}`,
    { clientWritable: true },
  );
  const dim = new ObservableNumber(dimIndex(player.dimension.id), {
    clientWritable: true,
  });

  new CustomForm(player, { translate: 'menu.create_teleport' })
    .closeButton()
    .textField({ translate: 'menu.field_name' }, name)
    .textField({ translate: 'menu.field_location' }, location, {
      description: { translate: 'menu.field_location_desc' },
    })
    .dropdown({ translate: 'menu.field_dimension' }, dim, DIMENSIONS)
    .spacer()
    .button({ translate: 'menu.save' }, () => {
      const pos = parsePos(location.getData());
      if (!name.getData().trim() || !pos) {
        player.sendMessage({ translate: 'menu.invalid' });
        return;
      }
      upsert({
        name: name.getData().trim(),
        kind: 'teleport',
        pos,
        dim: DIM_IDS[dim.getData()] ?? 'overworld',
      });
      player.sendMessage({ translate: 'menu.saved', with: [name.getData()] });
      go(() => showMain(player));
    })
    .show()
    .catch((e) => console.error(e));
}

// ---------- comandos do chat ----------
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
      go(() => showMain(player));
      return { status: CustomCommandStatus.Success };
    },
  );

  // executa um comando salvo pelo nome: /bs:run casa
  customCommandRegistry.registerCommand(
    {
      name: 'bs:run',
      description: 'Run a saved command',
      permissionLevel: CommandPermissionLevel.Any,
      cheatsRequired: true,
      mandatoryParameters: [
        { name: 'name', type: CustomCommandParamType.String },
      ],
    },
    (origin, name: string) => {
      const player = origin.sourceEntity;
      if (!(player instanceof Player)) {
        return {
          status: CustomCommandStatus.Failure,
          message: 'Players only.',
        };
      }
      const found = loadAll().find(
        (c) => c.name.toLowerCase() === name.toLowerCase(),
      );
      if (!found) {
        return { status: CustomCommandStatus.Failure, message: 'Not found.' };
      }
      system.run(() => execute(player, found));
      return { status: CustomCommandStatus.Success };
    },
  );
});
