import { BlockPermutation, Vector3 } from '@minecraft/server';

import {
  FACING_STATE,
  ITEM_FRONT_OFFSET,
  ITEM_HEIGHT,
  POWERED_STATE,
  SLOT_COUNT,
} from './constants';

export type Facing = 'north' | 'south' | 'east' | 'west';

interface Vec2 {
  x: number;
  z: number;
}

/** Onde o item fica dentro do bloco (vem dos parâmetros do componente). */
export interface ItemPlacement {
  /** Altura do item (0 = chão do bloco, 1 = topo). */
  height: number;
  /** Distância do centro do bloco, na direção da frente (negativo = fundo). */
  depth: number;
  /** Inverte esquerda/direita na posição dos itens (parâmetro mirror_slots). */
  mirror: boolean;
  /** Distância entre o centro de um slot e o do vizinho, em pixels do modelo (16 = 1 bloco). */
  spacing: number;
  /** Tamanho do item (1 = tamanho de mão). */
  scale: number;
  /** Rotação do item em graus [x, y, z]. */
  rotation: [number, number, number];
  /** Deslocamento fino do item [x, y, z] em pixels do modelo. */
  offset: [number, number, number];
  /** Itens planos (sprites: espada, porta, graveto...) se comportam diferente dos blocos 3D. */
  flat: FlatPlacement;
}

/** Posição própria dos itens planos (não são blocos). */
export interface FlatPlacement {
  depth: number;
  scale: number;
  rotation: [number, number, number];
  offset: [number, number, number];
}

export const DEFAULT_PLACEMENT: ItemPlacement = {
  height: ITEM_HEIGHT,
  depth: ITEM_FRONT_OFFSET,
  mirror: false,
  spacing: 5,
  scale: 0.62,
  rotation: [-14, -136, -5],
  offset: [-2.8, 0.4, -1.6],
  flat: {
    depth: -0.1,
    scale: 0.6,
    rotation: [0, 89, 0],
    offset: [0, 0, -0.4],
  },
};

/** Direção para onde a frente da prateleira aponta. */
const FRONT: Record<Facing, Vec2> = {
  north: { x: 0, z: -1 },
  south: { x: 0, z: 1 },
  east: { x: 1, z: 0 },
  west: { x: -1, z: 0 },
};

/** "Esquerda" de quem está olhando para a frente da prateleira. */
export const LEFT: Record<Facing, Vec2> = {
  north: { x: 1, z: 0 },
  south: { x: -1, z: 0 },
  east: { x: 0, z: 1 },
  west: { x: 0, z: -1 },
};

/**
 * Valor da propriedade bs:facing da entidade de exibição.
 * A animação gira o modelo em (valor * 90) graus: south 0°, west 90°, north 180°, east 270°.
 */
const FACING_INDEX: Record<Facing, number> = {
  south: 0,
  west: 1,
  north: 2,
  east: 3,
};

// estados custom não existem nos tipos do vanilla-data, por isso o "as never"
export function getState(perm: BlockPermutation, name: string) {
  return perm.getState(name as never) as boolean | number | string | undefined;
}

export function withState(
  perm: BlockPermutation,
  name: string,
  value: boolean | number | string,
) {
  return perm.withState(name as never, value as never);
}

export function getFacing(perm: BlockPermutation): Facing {
  return (getState(perm, FACING_STATE) as Facing | undefined) ?? 'north';
}

export function isPowered(perm: BlockPermutation): boolean {
  return getState(perm, POWERED_STATE) === true;
}

export function facingIndex(facing: Facing): number {
  return FACING_INDEX[facing];
}

/**
 * Converte o ponto clicado (relativo ao canto do bloco) no índice do slot.
 * 0 = esquerda, 2 = direita, do ponto de vista do jogador.
 */
export function slotFromFace(facing: Facing, faceLocation: Vector3): number {
  const left = LEFT[facing];
  const coord = left.x !== 0 ? faceLocation.x : faceLocation.z;
  const sign = left.x !== 0 ? left.x : left.z;
  const u = sign > 0 ? 1 - coord : coord;
  return Math.min(SLOT_COUNT - 1, Math.max(0, Math.floor(u * SLOT_COUNT)));
}

/** Posição no mundo onde a entidade de exibição do slot fica (centralizada no slot). */
export function slotWorldPosition(
  blockLoc: Vector3,
  facing: Facing,
  slot: number,
  placement: ItemPlacement = DEFAULT_PLACEMENT,
): Vector3 {
  const left = LEFT[facing];
  const front = FRONT[facing];
  // distância do centro do bloco até o centro do slot, no eixo lateral
  const side = placement.mirror ? -1 : 1;
  const lateral = side * (0.5 - (slot + 0.5) / SLOT_COUNT); // +1/3, 0, -1/3

  return {
    x: blockLoc.x + 0.5 + left.x * lateral + front.x * placement.depth,
    y: blockLoc.y + placement.height,
    z: blockLoc.z + 0.5 + left.z * lateral + front.z * placement.depth,
  };
}

/** Tag que liga a entidade a um bloco + slot (funciona mesmo depois do bloco sumir). */
export function displayTag(blockLoc: Vector3, slot: number): string {
  return `bs_shelf:${blockLoc.x}_${blockLoc.y}_${blockLoc.z}_${slot}`;
}

const TAG_REGEX = /^bs_shelf:(-?\d+)_(-?\d+)_(-?\d+)_(\d+)$/;

export function parseDisplayTag(
  tag: string,
): { location: Vector3; slot: number } | undefined {
  const m = TAG_REGEX.exec(tag);
  if (!m) return undefined;
  return {
    location: { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) },
    slot: Number(m[4]),
  };
}

/**
 * Onde a entidade de exibição fica: no centro do bloco, no chão, com rotação 0.
 * A posição do item dentro do bloco (slot, altura, profundidade) é feita pela
 * ANIMAÇÃO do cliente, a partir das propriedades da entidade.
 */
export function displayOrigin(blockLoc: Vector3): Vector3 {
  return { x: blockLoc.x + 0.5, y: blockLoc.y, z: blockLoc.z + 0.5 };
}
