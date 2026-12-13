import { Entity, ItemStack, BlockTypes, world } from '@minecraft/server';
import { FACING_PROPERTY, isShelfId } from './constants';
import {
  DEFAULT_PLACEMENT,
  ItemPlacement,
  facingIndex,
  getFacing,
  parseDisplayTag,
} from './shelfGeometry';

/** Deslocamento extra (em pixels do modelo) de um slot específico. */
export interface SlotOffset {
  x: number;
  y: number;
  z: number;
}

/** Ajuste fino de um tipo de item (somado ao que o bloco define). */
export interface Adjust {
  rx: number;
  ry: number;
  rz: number;
  /** Multiplicador do tamanho. */
  scale: number;
  px: number;
  py: number;
  pz: number;
}

export type ItemKind = 'block' | 'flat';

/** Ajuste de UM item específico (por typeId), somado ao ajuste do tipo (block/flat). */
export interface ItemOverride {
  /** Força o tipo. Sem valor = automático. */
  kind?: ItemKind;
  adj: Adjust;
}
export type ItemOverrides = Record<string, ItemOverride>;

/**
 * AJUSTE EXTRA da pose, somado ao que o bloco define (parâmetros de bs:shelf_logic).
 * block = itens que são blocos 3D (areia, pedra...); flat = itens planos (espada, porta...).
 * spacing, slots e os "flip" valem para os dois tipos.
 */
export interface ItemPose {
  block: Adjust;
  flat: Adjust;
  spacing: number;
  flipSlots: boolean;
  flipDepth: boolean;
  flipFacing: boolean;
  slots: SlotOffset[];
  /** Mostra no chat o que foi modificado ao ajustar (ligado por padrão). */
  logChanges: boolean;
}

export const NEUTRAL_ADJUST: Adjust = {
  rx: 0,
  ry: 0,
  rz: 0,
  scale: 1,
  px: 0,
  py: 0,
  pz: 0,
};

export const DEFAULT_POSE: ItemPose = {
  block: { ...NEUTRAL_ADJUST },
  flat: { ...NEUTRAL_ADJUST },
  spacing: 0,
  flipSlots: false,
  flipDepth: false,
  flipFacing: false,
  slots: [
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
  ],
  logChanges: true,
};

const POSE_KEY = 'bs:shelf_pose_v4';
const OVERRIDES_KEY = 'bs:shelf_item_overrides';
const ITEM_ID_KEY = 'bs:item_id';
const PLACEMENT_KEY = 'bs:placement';
const KIND_KEY = 'bs:kind';

const clamp = (v: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, v));

const warned = new Set<string>();

/**
 * setProperty que nunca derruba o fluxo: se a propriedade não existir na entidade
 * (behavior pack não recarregado ou shelf.json com erro), avisa uma vez no log e segue.
 */
export function safeSetProperty(
  entity: Entity,
  name: string,
  value: number | boolean | string,
): boolean {
  try {
    entity.setProperty(name, value);
    return true;
  } catch (e) {
    if (!warned.has(name)) {
      warned.add(name);
      console.warn(
        `[shelf] property ${name} missing on ${entity.typeId}; reload the world and check the content log for errors in the entity JSON (${e})`,
      );
    }
    return false;
  }
}

export function clonePose(p: ItemPose): ItemPose {
  return {
    ...p,
    block: { ...p.block },
    flat: { ...p.flat },
    slots: p.slots.map((s) => ({ ...s })),
  };
}

export function loadPose(): ItemPose {
  const base = clonePose(DEFAULT_POSE);
  try {
    const raw = world.getDynamicProperty(POSE_KEY);
    if (typeof raw === 'string') {
      const saved = JSON.parse(raw) as Partial<ItemPose>;
      const merged = { ...base, ...saved } as ItemPose;
      merged.block = { ...base.block, ...(saved.block ?? {}) };
      merged.flat = { ...base.flat, ...(saved.flat ?? {}) };
      merged.slots = base.slots.map((d, i) => ({
        ...d,
        ...(saved.slots?.[i] ?? {}),
      }));
      return merged;
    }
  } catch {
    // valor inválido: usa o padrão
  }
  return base;
}

export function savePose(pose: ItemPose): void {
  world.setDynamicProperty(POSE_KEY, JSON.stringify(pose));
}

let overridesCache: ItemOverrides | undefined;

export function loadOverrides(): ItemOverrides {
  if (overridesCache) return overridesCache;
  let out: ItemOverrides = {};
  try {
    const raw = world.getDynamicProperty(OVERRIDES_KEY);
    if (typeof raw === 'string') out = JSON.parse(raw) as ItemOverrides;
  } catch {
    out = {};
  }
  overridesCache = out;
  return out;
}

export function saveOverrides(overrides: ItemOverrides): void {
  overridesCache = overrides;
  world.setDynamicProperty(OVERRIDES_KEY, JSON.stringify(overrides));
}

export const isNeutralAdjust = (a: Adjust): boolean =>
  a.rx === 0 &&
  a.ry === 0 &&
  a.rz === 0 &&
  a.scale === 1 &&
  a.px === 0 &&
  a.py === 0 &&
  a.pz === 0;

/**
 * Blocos cujo item é desenhado como SPRITE plano na mão (portas, camas, placas, tochas, flores...),
 * mesmo o typeId sendo também um bloco. A API não informa como o item é desenhado, então é uma lista.
 * Corrija caso a caso com o ajuste por item (menu) que força o tipo.
 */
const FLAT_BLOCK_ITEMS =
  /(_door|_bed$|^minecraft:bed|_sign$|hanging_sign|_banner$|torch|ladder|rail$|^minecraft:rail|sapling|flower|tulip|orchid|allium|azure_bluet|daisy|poppy|dandelion|cornflower|lily|fern|grass|vine|redstone$|lever|_button$|^minecraft:cake|hopper|repeater|comparator|brewing_stand|cauldron|flower_pot|^minecraft:chain|candle|spore_blossom|roots|sprouts|bamboo$|sugar_cane|kelp|seagrass|coral$|_fan$|mushroom$|nether_wart|pitcher|torchflower|pink_petals|leaf_litter|wildflowers|bush)/;

/** Tipo padrão do item: bloco 3D ou plano (sprite). */
export function kindOf(item: ItemStack): ItemKind {
  const override = loadOverrides()[item.typeId];
  if (override?.kind) return override.kind;
  try {
    if (!BlockTypes.get(item.typeId)) return 'flat';
    return FLAT_BLOCK_ITEMS.test(item.typeId) ? 'flat' : 'block';
  } catch {
    return 'block';
  }
}

/** Guarda na entidade qual item ela mostra (para aplicar o ajuste específico dele). */
export function setDisplayItem(
  entity: Entity,
  typeId: string | undefined,
): boolean {
  const previous = getDisplayItem(entity);
  try {
    entity.setDynamicProperty(ITEM_ID_KEY, typeId);
  } catch {
    // entidade removida
  }
  return previous !== typeId;
}

function getDisplayItem(entity: Entity): string | undefined {
  try {
    const v = entity.getDynamicProperty(ITEM_ID_KEY);
    return typeof v === 'string' ? v : undefined;
  } catch {
    return undefined;
  }
}

export function setDisplayKind(entity: Entity, kind: ItemKind): void {
  try {
    entity.setDynamicProperty(KIND_KEY, kind);
  } catch {
    // entidade removida
  }
}

function getDisplayKind(entity: Entity): ItemKind {
  try {
    return entity.getDynamicProperty(KIND_KEY) === 'flat' ? 'flat' : 'block';
  } catch {
    return 'block';
  }
}

export function placementChanged(
  entity: Entity,
  placement: ItemPlacement,
): boolean {
  try {
    return (
      entity.getDynamicProperty(PLACEMENT_KEY) !== JSON.stringify(placement)
    );
  } catch {
    return true;
  }
}

/** Posição base guardada numa entidade de exibição (parâmetros do bloco). */
export function loadPlacement(entity: Entity): ItemPlacement {
  try {
    const raw = entity.getDynamicProperty(PLACEMENT_KEY);
    if (typeof raw === 'string') {
      const saved = JSON.parse(raw) as Partial<ItemPlacement>;
      return {
        ...DEFAULT_PLACEMENT,
        ...saved,
        flat: { ...DEFAULT_PLACEMENT.flat, ...(saved.flat ?? {}) },
      };
    }
  } catch {
    // usa o padrão
  }
  return { ...DEFAULT_PLACEMENT, flat: { ...DEFAULT_PLACEMENT.flat } };
}

/**
 * Copia a pose (e a posição do slot) para as propriedades da entidade.
 * A animação do cliente usa essas propriedades para posicionar o item:
 *   x = (slot - 1) * spacing + pos_x,  y = base_y + pos_y,  z = base_z + pos_z
 * Itens planos usam os parâmetros flat_* do bloco e o ajuste "flat" da pose.
 * Se `placement` vier (parâmetros do bloco), ele é guardado na entidade.
 */
export function applyPose(
  entity: Entity,
  pose: ItemPose = loadPose(),
  placement?: ItemPlacement,
): void {
  const info = entity
    .getTags()
    .map(parseDisplayTag)
    .find((t) => t !== undefined);
  const slot = clamp(info?.slot ?? 0, 0, 2);
  const offset = pose.slots[slot] ?? { x: 0, y: 0, z: 0 };

  if (placement) {
    try {
      entity.setDynamicProperty(PLACEMENT_KEY, JSON.stringify(placement));
    } catch {
      // entidade removida
    }
  }
  const place = placement ?? loadPlacement(entity);

  // valores efetivos por tipo de item
  const itemId = getDisplayItem(entity);
  const override = itemId ? loadOverrides()[itemId] : undefined;
  const kind = override?.kind ?? getDisplayKind(entity);
  const kindAdj = kind === 'flat' ? pose.flat : pose.block;
  const o = override?.adj;
  // ajuste do tipo + ajuste específico do item (rotação e deslocamento somam, escala multiplica)
  const adj: Adjust = {
    rx: kindAdj.rx + (o?.rx ?? 0),
    ry: kindAdj.ry + (o?.ry ?? 0),
    rz: kindAdj.rz + (o?.rz ?? 0),
    scale: kindAdj.scale * (o?.scale ?? 1),
    px: kindAdj.px + (o?.px ?? 0),
    py: kindAdj.py + (o?.py ?? 0),
    pz: kindAdj.pz + (o?.pz ?? 0),
  };
  const eff =
    kind === 'flat'
      ? place.flat
      : {
          depth: place.depth,
          scale: place.scale,
          rotation: place.rotation,
          offset: place.offset,
        };

  // direção para onde o modelo gira
  let facing = 0;
  if (info) {
    const block = entity.dimension.getBlock(info.location);
    if (block && isShelfId(block.typeId)) {
      facing = facingIndex(getFacing(block.permutation));
    }
  }
  if (pose.flipFacing) facing = (4 - facing) % 4;
  safeSetProperty(entity, FACING_PROPERTY, facing);

  const flipSlots = pose.flipSlots !== place.mirror;
  const set = (name: string, v: number, min = -32, max = 32) =>
    safeSetProperty(entity, name, clamp(v, min, max));

  set('bs:slot', slot, 0, 2);
  const spacing = place.spacing + pose.spacing;
  set('bs:spacing', flipSlots ? -spacing : spacing);
  set('bs:base_y', place.height * 16);
  // no modelo do bloco +z é o fundo: depth negativo (fundo) vira z positivo
  set('bs:base_z', -eff.depth * 16 * (pose.flipDepth ? -1 : 1));
  set('bs:rot_x', eff.rotation[0] + adj.rx, -360, 360);
  set('bs:rot_y', eff.rotation[1] + adj.ry, -360, 360);
  set('bs:rot_z', eff.rotation[2] + adj.rz, -360, 360);
  set('bs:item_scale', eff.scale * adj.scale, 0.05, 4);
  set('bs:pos_x', eff.offset[0] + adj.px + offset.x);
  set('bs:pos_y', eff.offset[1] + adj.py + offset.y);
  set('bs:pos_z', eff.offset[2] + adj.pz + offset.z);
}
