import type { CustomComponentParameters } from '@minecraft/server';
import { ITEM_FRONT_OFFSET, ITEM_HEIGHT } from './constants';
import { DEFAULT_PLACEMENT, ItemPlacement } from './shelfGeometry';

/**
 * Parâmetros do componente no JSON do bloco (a posição do item é definida AQUI):
 *
 * "bs:shelf_logic": {
 *     "hoppers": true,        // funis colocam e tiram itens da prateleira
 *     "hopper_amount": 1,     // itens movidos por funil a cada ciclo
 *     "comparator": true,     // emite sinal para comparadores
 *     "item_height": 0.5,     // altura do item no bloco (0 = chão, 1 = topo)
 *     "item_depth": -0.18,    // distância do centro do bloco até o item (negativo = para o fundo)
 *     "item_spacing": 5,      // pixels entre o centro de um slot e o do vizinho (16 = 1 bloco)
 *     "item_scale": 0.62,     // tamanho do item
 *     "item_rotation": [-14, -136, -5], // rotação do item em graus [x, y, z]
 *     "item_offset": [-2.8, 0.4, -1.6], // deslocamento fino [x, y, z] em pixels
 *     "mirror_slots": false,  // inverte esquerda/direita
 *
 *     // itens PLANOS (sprites: espada, porta, graveto...) têm posição própria, porque
 *     // o bloco 3D e o sprite têm profundidades diferentes:
 *     "flat_item_depth": -0.1,
 *     "flat_item_scale": 0.6,
 *     "flat_item_rotation": [0, 89, 0],
 *     "flat_item_offset": [0, 0, -0.4]
 * }
 *
 * O intervalo do ciclo dos funis é o "minecraft:tick" do bloco (vanilla: 8 ticks).
 * Mudanças nesses valores valem também para os itens já colocados.
 */
export interface ShelfConfig {
  hoppers: boolean;
  hopper_amount: number;
  comparator: boolean;
  item_height: number;
  item_depth: number;
  item_spacing: number;
  item_scale: number;
  item_rotation: [number, number, number];
  item_offset: [number, number, number];
  mirror_slots: boolean;
  flat_item_depth: number;
  flat_item_scale: number;
  flat_item_rotation: [number, number, number];
  flat_item_offset: [number, number, number];
}

function readNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function readVec3(
  value: unknown,
  d: [number, number, number],
  min: number,
  max: number,
): [number, number, number] {
  if (!Array.isArray(value)) return [d[0], d[1], d[2]];
  return [
    readNumber(value[0], d[0], min, max),
    readNumber(value[1], d[1], min, max),
    readNumber(value[2], d[2], min, max),
  ];
}

export function readConfig(
  args: CustomComponentParameters | undefined,
): ShelfConfig {
  const p = (args?.params ?? {}) as Partial<Record<keyof ShelfConfig, unknown>>;
  const amount =
    typeof p.hopper_amount === 'number' ? Math.floor(p.hopper_amount) : 1;

  return {
    hoppers: p.hoppers === true,
    hopper_amount: Math.min(64, Math.max(1, amount)),
    comparator: p.comparator === true,
    item_height: readNumber(p.item_height, ITEM_HEIGHT, 0, 1),
    item_depth: readNumber(p.item_depth, ITEM_FRONT_OFFSET, -0.5, 0.5),
    item_spacing: readNumber(p.item_spacing, DEFAULT_PLACEMENT.spacing, 0, 16),
    item_scale: readNumber(p.item_scale, DEFAULT_PLACEMENT.scale, 0.05, 4),
    item_rotation: readVec3(
      p.item_rotation,
      DEFAULT_PLACEMENT.rotation,
      -360,
      360,
    ),
    item_offset: readVec3(p.item_offset, DEFAULT_PLACEMENT.offset, -16, 16),
    mirror_slots: p.mirror_slots === true,
    flat_item_depth: readNumber(
      p.flat_item_depth,
      DEFAULT_PLACEMENT.flat.depth,
      -0.5,
      0.5,
    ),
    flat_item_scale: readNumber(
      p.flat_item_scale,
      DEFAULT_PLACEMENT.flat.scale,
      0.05,
      4,
    ),
    flat_item_rotation: readVec3(
      p.flat_item_rotation,
      DEFAULT_PLACEMENT.flat.rotation,
      -360,
      360,
    ),
    flat_item_offset: readVec3(
      p.flat_item_offset,
      DEFAULT_PLACEMENT.flat.offset,
      -16,
      16,
    ),
  };
}

/** Posição do item vinda da configuração do bloco. */
export function placementOf(cfg: ShelfConfig): ItemPlacement {
  return {
    height: cfg.item_height,
    depth: cfg.item_depth,
    mirror: cfg.mirror_slots,
    spacing: cfg.item_spacing,
    scale: cfg.item_scale,
    rotation: cfg.item_rotation,
    offset: cfg.item_offset,
    flat: {
      depth: cfg.flat_item_depth,
      scale: cfg.flat_item_scale,
      rotation: cfg.flat_item_rotation,
      offset: cfg.flat_item_offset,
    },
  };
}
