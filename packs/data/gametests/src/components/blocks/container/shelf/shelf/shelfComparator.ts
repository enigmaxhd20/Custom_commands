import { Block, Vector3 } from '@minecraft/server';
import {
  COMPARATOR_FACES_STATE,
  COMPARATOR_SIGNAL_STATE,
  SLOT_COUNT,
} from './constants';
import { getState } from './shelfGeometry';
import { getSlotItem } from './shelfDisplay';

/** Mesma ordem dos bits usada nas permutations do JSON. */
const COMPARATOR_FACES: { x: number; z: number }[] = [
  { x: 0, z: -1 }, // north
  { x: 0, z: 1 }, // south
  { x: 1, z: 0 }, // east
  { x: -1, z: 0 }, // west
];

const COMPARATOR_BLOCKS = new Set([
  'minecraft:comparator',
  'minecraft:unpowered_comparator',
  'minecraft:powered_comparator',
]);

/** Sinal igual ao de um container vanilla: 0 se vazio, senão 1..15 pela ocupação. */
export function comparatorLevel(block: Block): number {
  let fullness = 0;
  let occupied = false;
  for (let slot = 0; slot < SLOT_COUNT; slot++) {
    const item = getSlotItem(block, slot);
    if (!item) continue;
    occupied = true;
    fullness += item.amount / item.maxAmount;
  }
  return occupied ? Math.floor((fullness / SLOT_COUNT) * 14) + 1 : 0;
}

function blockAt(block: Block, offset: Vector3): Block | undefined {
  try {
    return block.offset(offset);
  } catch {
    return undefined; // chunk vizinho não carregado
  }
}

/**
 * Faces que levam a um comparador: comparador encostado na face,
 * ou bloco sólido encostado com um comparador logo depois (só uma face).
 */
function comparatorFaces(block: Block): number {
  let direct = 0;
  let solid = 0;
  COMPARATOR_FACES.forEach((dir, index) => {
    const adjacent = blockAt(block, { x: dir.x, y: 0, z: dir.z });
    if (adjacent && COMPARATOR_BLOCKS.has(adjacent.typeId)) {
      direct |= 1 << index;
    } else if (solid === 0 && adjacent?.isSolid) {
      const beyond = blockAt(block, { x: dir.x * 2, y: 0, z: dir.z * 2 });
      if (beyond && COMPARATOR_BLOCKS.has(beyond.typeId)) solid = 1 << index;
    }
  });
  return direct | solid;
}

/** Atualiza os estados de sinal do comparador. enabled = false zera a saída. */
export function updateComparator(block: Block, enabled: boolean): void {
  const level = enabled ? comparatorLevel(block) : 0;
  const faces = level > 0 ? comparatorFaces(block) : 0;

  const perm = block.permutation;
  if (
    getState(perm, COMPARATOR_SIGNAL_STATE) === level &&
    getState(perm, COMPARATOR_FACES_STATE) === faces
  )
    return;

  block.setPermutation(
    perm
      .withState(COMPARATOR_SIGNAL_STATE as never, level as never)
      .withState(COMPARATOR_FACES_STATE as never, faces as never),
  );
}
