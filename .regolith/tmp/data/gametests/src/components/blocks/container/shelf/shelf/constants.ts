/** Todos os blocos que usam o componente bs:shelf_logic (adicione as outras madeiras aqui). */
export const SHELF_IDS = new Set<string>(['bs:palm_shelf']);
export const isShelfId = (id: string | undefined) =>
  id !== undefined && SHELF_IDS.has(id);

export const DISPLAY_ID = 'bs:shelf_item';
/** Propriedade da entidade de exibição que diz para onde o modelo gira (0..3). */
export const FACING_PROPERTY = 'bs:facing';
export const SHELF_COMPONENT_ID = 'bs:shelf_logic';

export const POWERED_STATE = 'bs:powered';
export const FACING_STATE = 'minecraft:cardinal_direction';
export const COMPARATOR_SIGNAL_STATE = 'bs:comparator_signal';
export const COMPARATOR_FACES_STATE = 'bs:comparator_faces';

/** Itens por prateleira (igual ao vanilla). */
export const SLOT_COUNT = 3;
/** Máximo de prateleiras energizadas ligadas lado a lado. */
export const MAX_CONNECTED = 3;
/** Tamanho da hotbar. */
export const HOTBAR_SIZE = 9;

/**
 * Distância do centro do bloco até o item, na direção da frente (em blocos).
 * Negativo = em direção ao fundo. A prateleira fica encostada no fundo do bloco
 * (interior em z 4..7 px), então o item fica ~0.34 atrás do centro.
 * Se o item ficar torto em profundidade, ajuste só este valor.
 */
export const ITEM_FRONT_OFFSET = -0.18;
/** Altura da entidade de exibição dentro do bloco (0 = chão do bloco). */
export const ITEM_HEIGHT = 0.5;

export const SOUND_ADD = 'block.itemframe.add_item';
export const SOUND_REMOVE = 'block.itemframe.remove_item';

/** Chave da dynamic property (block entity) que guarda o id da entidade de cada slot. */
export const slotKey = (slot: number) => `bs:slot_${slot}`;
