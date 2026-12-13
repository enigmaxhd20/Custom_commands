import {
  Block,
  BlockComponentPlayerBreakEvent,
  BlockComponentPlayerInteractEvent,
  BlockComponentTickEvent,
  BlockCustomComponent,
  CustomComponentParameters,
  Container,
  Player,
  Vector3,
} from '@minecraft/server';
import {
  HOTBAR_SIZE,
  MAX_CONNECTED,
  POWERED_STATE,
  SLOT_COUNT,
  SOUND_ADD,
  SOUND_REMOVE,
  isShelfId,
} from './constants';
import { placementOf, readConfig } from './shelfConfing';
import { updateComparator } from './shelfComparator';
import { runHoppers } from './shelfHopper';
import {
  Facing,
  ItemPlacement,
  LEFT,
  getFacing,
  isPowered,
  slotFromFace,
  withState,
} from './shelfGeometry';
import {
  dropAllDisplays,
  getSlotItem,
  restoreDisplays,
  setSlotItem,
} from './shelfDisplay';

function getPlayerContainer(player: Player): Container | undefined {
  return player.getComponent('minecraft:inventory')?.container;
}

/** Clique normal: troca o item da mão com o item do slot clicado. */
function swapSingle(
  block: Block,
  player: Player,
  slot: number,
  placement: ItemPlacement,
): boolean {
  const container = getPlayerContainer(player);
  if (!container) return false;

  const handSlot = player.selectedSlotIndex;
  const held = container.getItem(handSlot);
  const stored = getSlotItem(block, slot);
  if (!held && !stored) return false;

  // se a prateleira não conseguiu guardar o item, ele continua com o jogador (nada some nem duplica)
  if (!setSlotItem(block, slot, held, placement)) return false;
  container.setItem(handSlot, stored);

  block.dimension.playSound(held ? SOUND_ADD : SOUND_REMOVE, block.center());
  return true;
}

/** Vizinha conectável: mesma prateleira, mesma direção e também energizada. */
function isConnectable(
  block: Block | undefined,
  facing: Facing,
): block is Block {
  return (
    !!block &&
    isShelfId(block.typeId) &&
    getFacing(block.permutation) === facing &&
    isPowered(block.permutation)
  );
}

function safeOffset(block: Block, dx: number, dz: number): Block | undefined {
  try {
    return block.offset({ x: dx, y: 0, z: dz });
  } catch {
    return undefined; // chunk não carregado
  }
}

const REDSTONE_NEIGHBORS: readonly Vector3[] = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: -1, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 },
];

function measurePower(block: Block): number {
  let max = 0;
  for (const direction of REDSTONE_NEIGHBORS) {
    let neighbor: Block | undefined;
    try {
      neighbor = block.offset(direction);
    } catch {
      continue;
    }
    const power = neighbor?.getRedstonePower();
    if (typeof power === 'number' && power > max) max = power;
  }
  return max;
}

/** Monta a fileira de prateleiras energizadas (máx. 3), da esquerda para a direita. */
function collectRow(block: Block, facing: Facing): Block[] {
  const left = LEFT[facing];
  const lefts: Block[] = [];
  const rights: Block[] = [];

  let cur: Block | undefined = block;
  while (lefts.length < MAX_CONNECTED - 1) {
    cur = safeOffset(cur, left.x, left.z);
    if (!isConnectable(cur, facing)) break;
    lefts.push(cur);
  }

  cur = block;
  while (rights.length < MAX_CONNECTED - 1) {
    cur = safeOffset(cur, -left.x, -left.z);
    if (!isConnectable(cur, facing)) break;
    rights.push(cur);
  }

  const row = [...lefts.reverse(), block, ...rights];
  if (row.length <= MAX_CONNECTED) return row;

  // fileira maior que 3: pega a janela de 3 que contém a prateleira clicada
  const index = lefts.length;
  const start = Math.min(Math.max(index - 1, 0), row.length - MAX_CONNECTED);
  return row.slice(start, start + MAX_CONNECTED);
}

/**
 * Clique com a prateleira energizada: troca todos os itens da fileira com a hotbar.
 * Prateleira k (da esquerda), slot j  <->  hotbar 3k + j.
 */
function swapRow(
  block: Block,
  player: Player,
  facing: Facing,
  placement: ItemPlacement,
): Block[] {
  const container = getPlayerContainer(player);
  if (!container) return [];

  const row = collectRow(block, facing);
  let changed = false;

  row.forEach((shelf, k) => {
    for (let j = 0; j < SLOT_COUNT; j++) {
      const hotbarSlot = k * SLOT_COUNT + j;
      if (hotbarSlot >= HOTBAR_SIZE) return;

      const fromPlayer = container.getItem(hotbarSlot);
      const fromShelf = getSlotItem(shelf, j);
      if (!fromPlayer && !fromShelf) continue;

      if (!setSlotItem(shelf, j, fromPlayer, placement)) continue;
      container.setItem(hotbarSlot, fromShelf);
      changed = true;
    }
  });

  if (changed) block.dimension.playSound(SOUND_ADD, block.center());
  return changed ? row : [];
}

export const shelfComponent: BlockCustomComponent = {
  onPlayerInteract(
    { block, player, face, faceLocation }: BlockComponentPlayerInteractEvent,
    args: CustomComponentParameters,
  ) {
    if (!player || !faceLocation) return;

    const facing = getFacing(block.permutation);
    if (face.toLowerCase() !== facing) return; // só a frente da prateleira

    const cfg = readConfig(args);
    const placement = placementOf(cfg);
    if (isPowered(block.permutation)) {
      // as vizinhas da fileira também mudaram: atualiza o comparador de todas
      for (const shelf of swapRow(block, player, facing, placement))
        updateComparator(shelf, cfg.comparator);
    } else if (
      swapSingle(block, player, slotFromFace(facing, faceLocation), placement)
    ) {
      updateComparator(block, cfg.comparator);
    }
  },

  /** Ciclo dos funis + checagem de comparador (intervalo = "minecraft:tick" do bloco). */
  onTick({ block }: BlockComponentTickEvent, args: CustomComponentParameters) {
    const powered = measurePower(block) > 0;
    if (isPowered(block.permutation) !== powered) {
      block.setPermutation(
        withState(block.permutation, POWERED_STATE, powered),
      );
    }
    const cfg = readConfig(args);
    const placement = placementOf(cfg);
    // recria a entidade visual se ela sumiu (os itens estão guardados por script)
    restoreDisplays(block, placement);
    if (cfg.hoppers) runHoppers(block, cfg.hopper_amount, placement);
    // também roda sem mudança de itens: detecta comparador colocado/removido ao lado
    updateComparator(block, cfg.comparator);
  },

  onPlayerBreak({ block, dimension }: BlockComponentPlayerBreakEvent) {
    // os itens estão guardados por script (chave = dimensão + posição), então ainda dá para dropar
    dropAllDisplays(dimension, block.location);
  },
};
