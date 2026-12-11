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

/** Posição no mundo onde a entidade de exibição do slot fica. */
export function slotWorldPosition(
  blockLoc: Vector3,
  facing: Facing,
  slot: number,
): Vector3 {
  const left = LEFT[facing];
  const front = FRONT[facing];
  // distância do centro do bloco até o centro do slot, no eixo lateral
  const lateral = 0.5 - (slot + 0.5) / SLOT_COUNT; // +1/3, 0, -1/3

  return {
    x: blockLoc.x + 0.5 + left.x * lateral + front.x * ITEM_FRONT_OFFSET,
    y: blockLoc.y + ITEM_HEIGHT,
    z: blockLoc.z + 0.5 + left.z * lateral + front.z * ITEM_FRONT_OFFSET,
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
