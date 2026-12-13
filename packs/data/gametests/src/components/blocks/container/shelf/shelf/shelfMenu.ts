import {
  CommandPermissionLevel,
  CustomCommandOrigin,
  CustomCommandRegistry,
  CustomCommandStatus,
  Player,
  RawMessage,
  system,
  world,
} from '@minecraft/server';
import {
  CustomForm,
  DataDrivenScreenClosedReason,
  ObservableBoolean,
  ObservableNumber,
} from '@minecraft/server-ui';
import { DISPLAY_ID } from './constants';
import { DEFAULT_PLACEMENT, ItemPlacement } from './shelfGeometry';
import {
  Adjust,
  DEFAULT_POSE,
  ItemKind,
  ItemOverrides,
  ItemPose,
  NEUTRAL_ADJUST,
  applyPose,
  clonePose,
  isNeutralAdjust,
  loadOverrides,
  loadPlacement,
  loadPose,
  saveOverrides,
  savePose,
} from './shelfPose';

/**
 * Menu de ajuste dos itens (formato novo, data-driven UI / ore ui):  /bs:shelfmenu
 *
 * - Tempo real: cada slider/toggle aplica a pose nas prateleiras na hora.
 * - Ajustes finos: passos de 1 grau, 0.01 de escala e 0.1 pixel.
 * - Dois blocos de ajuste: itens que são BLOCOS 3D e itens PLANOS (espada, porta...).
 *   A posição base de cada tipo vem do bloco (item_* e flat_item_* em bs:shelf_logic).
 * - Log no chat (ligado por padrão): durante o ajuste mostra SÓ o que mudou;
 *   ao fechar mostra tudo, completo, com os valores finais para o JSON do bloco.
 * - Textos por chaves de tradução (texts/*.lang, "bs.shelf.*").
 * Requer @minecraft/server-ui beta/preview (DDUI é experimental).
 */

const DIMENSIONS = ['overworld', 'nether', 'the_end'];
const MAX_TRIES = 6;
const LOG_DELAY_TICKS = 10;
const SLOT_KEYS = [
  'bs.shelf.slot.left',
  'bs.shelf.slot.middle',
  'bs.shelf.slot.right',
];

/** Texto traduzido para a UI (lido do arquivo .lang do idioma do jogador). */
const t = (key: string) => ({ translate: key });

function applyEverywhere(pose: ItemPose): number {
  let count = 0;
  for (const id of DIMENSIONS) {
    for (const entity of world
      .getDimension(id)
      .getEntities({ type: DISPLAY_ID })) {
      applyPose(entity, pose);
      count++;
    }
  }
  return count;
}

/** Posição base atual (do bloco): lida de qualquer entidade de exibição carregada. */
function currentPlacement(): ItemPlacement {
  for (const id of DIMENSIONS) {
    const [entity] = world.getDimension(id).getEntities({ type: DISPLAY_ID });
    if (entity) return loadPlacement(entity);
  }
  return { ...DEFAULT_PLACEMENT, flat: { ...DEFAULT_PLACEMENT.flat } };
}

const round = (n: number, digits = 2): number => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

const trio = (a: number, b: number, c: number): string =>
  `${round(a, 2)}, ${round(b, 2)}, ${round(c, 2)}`;

const line = (key: string, ...args: (string | number)[]): RawMessage => ({
  translate: key,
  with: args.map(String),
});

// ---------------------------------------------------------------------------------------------
// Diferenças (log só com o que mudou)
// ---------------------------------------------------------------------------------------------

interface Entry {
  group: string;
  label: string;
  value: string;
}

const ADJUST_LABELS: [keyof Adjust, string][] = [
  ['rx', 'bs.shelf.rot_x'],
  ['ry', 'bs.shelf.rot_y'],
  ['rz', 'bs.shelf.rot_z'],
  ['scale', 'bs.shelf.scale'],
  ['px', 'bs.shelf.pos_x'],
  ['py', 'bs.shelf.pos_y'],
  ['pz', 'bs.shelf.pos_z'],
];

/** Achata a pose em uma lista (grupo, rótulo, valor) para comparar duas versões. */
function flatten(
  p: ItemPose,
  itemId?: string,
  itemAdj?: Adjust,
  itemKind?: number,
): Map<string, Entry> {
  const out = new Map<string, Entry>();
  const add = (
    id: string,
    group: string,
    label: string,
    value: string | number | boolean,
  ) =>
    out.set(id, {
      group,
      label,
      value: typeof value === 'boolean' ? (value ? '✔' : '✘') : String(value),
    });

  for (const [kind, group] of [
    ['block', 'bs.shelf.group.block'],
    ['flat', 'bs.shelf.group.flat'],
  ] as const) {
    for (const [field, label] of ADJUST_LABELS)
      add(`${kind}.${field}`, group, label, p[kind][field]);
  }
  add('spacing', 'bs.shelf.group.global', 'bs.shelf.spacing', p.spacing);
  add('flipSlots', 'bs.shelf.group.global', 'bs.shelf.flip_slots', p.flipSlots);
  add('flipDepth', 'bs.shelf.group.global', 'bs.shelf.flip_depth', p.flipDepth);
  add(
    'flipFacing',
    'bs.shelf.group.global',
    'bs.shelf.flip_facing',
    p.flipFacing,
  );
  if (itemId && itemAdj) {
    for (const [field, label] of ADJUST_LABELS)
      add(`item.${field}`, itemId, label, itemAdj[field]);
    add('item.kind', itemId, 'bs.shelf.item_kind', itemKind ?? 0);
  }
  p.slots.forEach((s, i) => {
    add(`slot${i}.x`, SLOT_KEYS[i], 'bs.shelf.axis_x', s.x);
    add(`slot${i}.y`, SLOT_KEYS[i], 'bs.shelf.axis_y', s.y);
    add(`slot${i}.z`, SLOT_KEYS[i], 'bs.shelf.axis_z', s.z);
  });
  return out;
}

/** Só o que mudou entre duas poses, como mensagens traduzidas "[grupo] rótulo: antes → depois". */
function diffMessages(
  before: ItemPose,
  after: ItemPose,
  beforeItem?: { id?: string; adj?: Adjust; kind?: number },
  afterItem?: { id?: string; adj?: Adjust; kind?: number },
): RawMessage[] {
  const a = flatten(before, beforeItem?.id, beforeItem?.adj, beforeItem?.kind);
  const out: RawMessage[] = [];
  for (const [id, now] of flatten(
    after,
    afterItem?.id,
    afterItem?.adj,
    afterItem?.kind,
  )) {
    const old = a.get(id);
    if (!old || old.value === now.value) continue;
    out.push({
      translate: 'bs.shelf.log.change',
      with: {
        rawtext: [
          now.group.startsWith('bs.')
            ? { translate: now.group }
            : { text: now.group },
          { translate: now.label },
          { text: old.value },
          { text: now.value },
        ],
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Resumo completo (ao fechar)
// ---------------------------------------------------------------------------------------------

function finalBlockParams(
  p: ItemPose,
  base: ItemPlacement,
): Record<string, unknown> {
  const rot = (b: [number, number, number], a: Adjust) =>
    [b[0] + a.rx, b[1] + a.ry, b[2] + a.rz].map((v) => round(v, 1));
  const off = (b: [number, number, number], a: Adjust) =>
    [b[0] + a.px, b[1] + a.py, b[2] + a.pz].map((v) => round(v, 1));
  return {
    item_rotation: rot(base.rotation, p.block),
    item_scale: round(base.scale * p.block.scale, 3),
    item_offset: off(base.offset, p.block),
    item_spacing: round(base.spacing + p.spacing, 2),
    flat_item_rotation: rot(base.flat.rotation, p.flat),
    flat_item_scale: round(base.flat.scale * p.flat.scale, 3),
    flat_item_offset: off(base.flat.offset, p.flat),
  };
}

/** Resumo COMPLETO (tudo, não só o que mudou). */
function summaryMessages(
  p: ItemPose,
  base: ItemPlacement,
  overrides: ItemOverrides,
): RawMessage[] {
  const yesNo = (v: boolean): RawMessage => ({
    translate: v ? 'bs.shelf.yes' : 'bs.shelf.no',
  });
  const out: RawMessage[] = [line('bs.shelf.log.title')];

  for (const [kind, group] of [
    ['block', 'bs.shelf.group.block'],
    ['flat', 'bs.shelf.group.flat'],
  ] as const) {
    const a = p[kind];
    out.push(
      {
        translate: 'bs.shelf.log.kind',
        with: { rawtext: [{ translate: group }] },
      },
      line('bs.shelf.log.rotation', trio(a.rx, a.ry, a.rz)),
      line('bs.shelf.log.scale', a.scale),
      line('bs.shelf.log.offset', trio(a.px, a.py, a.pz)),
    );
  }
  out.push(line('bs.shelf.log.spacing', p.spacing));
  p.slots.forEach((s, i) =>
    out.push({
      translate: 'bs.shelf.log.slot',
      with: {
        rawtext: [{ translate: SLOT_KEYS[i] }, { text: trio(s.x, s.y, s.z) }],
      },
    }),
  );
  out.push({
    translate: 'bs.shelf.log.flips',
    with: {
      rawtext: [yesNo(p.flipSlots), yesNo(p.flipDepth), yesNo(p.flipFacing)],
    },
  });
  const ids = Object.keys(overrides);
  if (ids.length > 0) {
    out.push(line('bs.shelf.log.items'));
    for (const id of ids)
      out.push({ text: `§7  ${id}: ${JSON.stringify(overrides[id])}` });
  }
  out.push(line('bs.shelf.log.json'), {
    text: `§7${JSON.stringify(finalBlockParams(p, base))}`,
  });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------------------------

/** typeId do item na mão do jogador (alvo do ajuste "deste item"). */
function heldItemId(player: Player): string | undefined {
  try {
    const container = player.getComponent('minecraft:inventory')?.container;
    return container?.getItem(player.selectedSlotIndex)?.typeId;
  } catch {
    return undefined;
  }
}

const KIND_FROM_SEL: (ItemKind | undefined)[] = [undefined, 'block', 'flat'];

function openMenu(player: Player, attempt = 0): void {
  const start = loadPose();
  const itemId = heldItemId(player);
  const overrides = loadOverrides();
  const startOverride = itemId ? overrides[itemId] : undefined;
  const num = (v: number) => new ObservableNumber(v, { clientWritable: true });
  const bool = (v: boolean) =>
    new ObservableBoolean(v, { clientWritable: true });

  const adjustObs = (a: Adjust) => ({
    rx: num(a.rx),
    ry: num(a.ry),
    rz: num(a.rz),
    scale: num(a.scale),
    px: num(a.px),
    py: num(a.py),
    pz: num(a.pz),
  });
  const block = adjustObs(start.block);
  const flat = adjustObs(start.flat);
  const spacing = num(start.spacing);
  const slots = start.slots.map((s) => ({
    x: num(s.x),
    y: num(s.y),
    z: num(s.z),
  }));
  const flipSlots = bool(start.flipSlots);
  const flipDepth = bool(start.flipDepth);
  const flipFacing = bool(start.flipFacing);
  const logChanges = bool(start.logChanges);
  // ajuste ESPECÍFICO do item que está na mão (por typeId): tamanho/posição de itens que fogem do padrão
  const item = adjustObs(startOverride?.adj ?? NEUTRAL_ADJUST);
  const itemKindSel = num(
    Math.max(0, KIND_FROM_SEL.indexOf(startOverride?.kind)),
  );

  const readAdjust = (o: ReturnType<typeof adjustObs>): Adjust => ({
    rx: round(o.rx.getData(), 1),
    ry: round(o.ry.getData(), 1),
    rz: round(o.rz.getData(), 1),
    scale: round(o.scale.getData(), 2),
    px: round(o.px.getData(), 2),
    py: round(o.py.getData(), 2),
    pz: round(o.pz.getData(), 2),
  });
  const read = (): ItemPose => ({
    block: readAdjust(block),
    flat: readAdjust(flat),
    spacing: round(spacing.getData(), 2),
    slots: slots.map((s) => ({
      x: round(s.x.getData(), 2),
      y: round(s.y.getData(), 2),
      z: round(s.z.getData(), 2),
    })),
    flipSlots: flipSlots.getData(),
    flipDepth: flipDepth.getData(),
    flipFacing: flipFacing.getData(),
    logChanges: logChanges.getData(),
  });

  const setAdjust = (o: ReturnType<typeof adjustObs>, a: Adjust): void => {
    o.rx.setData(a.rx);
    o.ry.setData(a.ry);
    o.rz.setData(a.rz);
    o.scale.setData(a.scale);
    o.px.setData(a.px);
    o.py.setData(a.py);
    o.pz.setData(a.pz);
  };
  const setAll = (p: ItemPose): void => {
    setAdjust(block, p.block);
    setAdjust(flat, p.flat);
    spacing.setData(p.spacing);
    p.slots.forEach((s, i) => {
      slots[i].x.setData(s.x);
      slots[i].y.setData(s.y);
      slots[i].z.setData(s.z);
    });
    flipSlots.setData(p.flipSlots);
    flipDepth.setData(p.flipDepth);
    flipFacing.setData(p.flipFacing);
  };

  /** Grava (ou apaga, se voltou ao neutro) o ajuste do item que está na mão. */
  const syncOverride = (): void => {
    if (!itemId) return;
    const adj = readAdjust(item);
    const kind = KIND_FROM_SEL[Math.round(itemKindSel.getData())];
    const next: ItemOverrides = { ...loadOverrides() };
    if (isNeutralAdjust(adj) && !kind) delete next[itemId];
    else next[itemId] = { ...(kind ? { kind } : {}), adj };
    saveOverrides(next);
  };
  const itemState = () => ({
    id: itemId,
    adj: readAdjust(item),
    kind: Math.round(itemKindSel.getData()),
  });

  // log: guarda a última pose já informada; só o que mudou desde então vai para o chat
  let lastLogged = clonePose(start);
  let lastItem = itemState();
  let logTimer: number | undefined;
  const flushLog = (): void => {
    logTimer = undefined;
    const pose = read();
    const nowItem = itemState();
    const changes = diffMessages(lastLogged, pose, lastItem, nowItem);
    lastLogged = clonePose(pose);
    lastItem = nowItem;
    if (changes.length === 0 || !pose.logChanges) return;
    for (const msg of changes) player.sendMessage(msg);
  };

  // tempo real: qualquer mudança agenda UMA aplicação no próximo tick
  let pending = false;
  const live = (): void => {
    if (pending) return;
    pending = true;
    system.run(() => {
      pending = false;
      const pose = read();
      savePose(pose);
      syncOverride();
      const count = applyEverywhere(pose);
      console.log(
        `[shelf-menu] live pose ${JSON.stringify(pose)} (${count} displays)`,
      );
      // agrupa vários movimentos do slider numa mensagem só
      if (logTimer !== undefined) system.clearRun(logTimer);
      logTimer = system.runTimeout(flushLog, LOG_DELAY_TICKS);
    });
  };
  const blockObs = Object.values(block);
  const flatObs = Object.values(flat);
  const all = [
    ...blockObs,
    ...flatObs,
    ...Object.values(item),
    itemKindSel,
    spacing,
    ...slots.flatMap((s) => [s.x, s.y, s.z]),
  ];
  for (const o of all) o.subscribe(live);
  for (const o of [flipSlots, flipDepth, flipFacing, logChanges])
    o.subscribe(live);

  const form = new CustomForm(player, t('bs.shelf.menu.title')).closeButton();

  // passos finos: 1 grau, 0.01 de escala, 0.1 pixel
  const adjustSection = (
    header: string,
    o: ReturnType<typeof adjustObs>,
  ): void => {
    form
      .header(t(header))
      .slider(t('bs.shelf.rot_x'), o.rx, -180, 180, { step: 1 })
      .slider(t('bs.shelf.rot_y'), o.ry, -180, 180, { step: 1 })
      .slider(t('bs.shelf.rot_z'), o.rz, -180, 180, { step: 1 })
      .slider(t('bs.shelf.scale'), o.scale, 0.2, 3, {
        step: 0.01,
        description: t('bs.shelf.scale.desc'),
        fixedFormatDigits: 2,
      })
      .slider(t('bs.shelf.pos_x'), o.px, -8, 8, {
        step: 0.1,
        description: t('bs.shelf.pos_x.desc'),
        fixedFormatDigits: 1,
      })
      .slider(t('bs.shelf.pos_y'), o.py, -8, 8, {
        step: 0.1,
        description: t('bs.shelf.pos_y.desc'),
        fixedFormatDigits: 1,
      })
      .slider(t('bs.shelf.pos_z'), o.pz, -8, 8, {
        step: 0.1,
        description: t('bs.shelf.pos_z.desc'),
        fixedFormatDigits: 1,
      });
  };

  adjustSection('bs.shelf.header.block', block);
  form.divider();
  adjustSection('bs.shelf.header.flat', flat);
  if (itemId) {
    form
      .divider()
      .header({ translate: 'bs.shelf.header.item' })
      .label(itemId)
      .dropdown(t('bs.shelf.item_kind'), itemKindSel, [
        { label: t('bs.shelf.kind.auto'), value: 0 },
        { label: t('bs.shelf.kind.block'), value: 1 },
        { label: t('bs.shelf.kind.flat'), value: 2 },
      ]);
    adjustSection('bs.shelf.header.item_adjust', item);
  } else {
    form.divider().label(t('bs.shelf.item.none'));
  }
  form
    .divider()
    .header(t('bs.shelf.header.spacing'))
    .slider(t('bs.shelf.spacing'), spacing, -4, 4, {
      step: 0.05,
      description: t('bs.shelf.spacing.desc'),
      fixedFormatDigits: 2,
    });

  slots.forEach((s, i) => {
    form
      .divider()
      .header(t(`${SLOT_KEYS[i]}.header`))
      .slider(t('bs.shelf.axis_x'), s.x, -4, 4, {
        step: 0.1,
        fixedFormatDigits: 1,
      })
      .slider(t('bs.shelf.axis_y'), s.y, -4, 4, {
        step: 0.1,
        fixedFormatDigits: 1,
      })
      .slider(t('bs.shelf.axis_z'), s.z, -4, 4, {
        step: 0.1,
        fixedFormatDigits: 1,
      });
  });

  form
    .divider()
    .header(t('bs.shelf.header.fix'))
    .toggle(t('bs.shelf.flip_slots'), flipSlots, {
      description: t('bs.shelf.flip_slots.desc'),
    })
    .toggle(t('bs.shelf.flip_depth'), flipDepth, {
      description: t('bs.shelf.flip_depth.desc'),
    })
    .toggle(t('bs.shelf.flip_facing'), flipFacing, {
      description: t('bs.shelf.flip_facing.desc'),
    })
    .divider()
    .header(t('bs.shelf.header.log'))
    .toggle(t('bs.shelf.log_changes'), logChanges, {
      description: t('bs.shelf.log_changes.desc'),
    })
    .spacer()
    .button(t('bs.shelf.button.reset'), () => setAll(clonePose(DEFAULT_POSE)))
    .show()
    .then((reason) => {
      if (reason === DataDrivenScreenClosedReason.UserBusy) {
        // o chat estava aberto (o comando foi digitado nele): tenta de novo
        if (attempt < MAX_TRIES) {
          if (attempt === 0)
            player.sendMessage(line('bs.shelf.msg.close_chat'));
          system.runTimeout(() => openMenu(player, attempt + 1), 20);
        } else {
          player.sendMessage(line('bs.shelf.msg.failed'));
        }
        return;
      }
      if (logTimer !== undefined) system.clearRun(logTimer);
      const pose = read();
      savePose(pose);
      syncOverride();
      applyEverywhere(pose);
      console.log(`[shelf-menu] final pose ${JSON.stringify(pose)}`);
      if (pose.logChanges) {
        for (const msg of summaryMessages(
          pose,
          currentPlacement(),
          loadOverrides(),
        ))
          player.sendMessage(msg);
      }
    })
    .catch((e) => {
      console.warn(`[shelf] menu error: ${e}`);
      player.sendMessage(line('bs.shelf.msg.error', String(e)));
    });
}

export function registerShelfMenu(registry: CustomCommandRegistry): void {
  registry.registerCommand(
    {
      name: 'bs:shelfmenu',
      description: 'bs.shelf.command.menu',
      permissionLevel: CommandPermissionLevel.GameDirectors,
    },
    (origin: CustomCommandOrigin) => {
      const source = origin.sourceEntity;
      if (!(source instanceof Player)) {
        return {
          status: CustomCommandStatus.Failure,
          message: 'bs.shelf.msg.player_only',
        };
      }
      system.run(() => openMenu(source));
      return {
        status: CustomCommandStatus.Success,
        message: 'bs.shelf.msg.opening',
      };
    },
  );
}
