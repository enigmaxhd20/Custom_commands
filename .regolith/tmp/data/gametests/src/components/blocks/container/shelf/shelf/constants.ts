/** Every block that uses the bs:shelf_logic component (add the other wood types here). */
export const SHELF_IDS = new Set<string>(["bs:palm_shelf"]);
export const isShelfId = (id: string | undefined) => id !== undefined && SHELF_IDS.has(id);

export const DISPLAY_ID = "bs:shelf_item";
/** Display entity property that tells which way the model turns (0..3). */
export const FACING_PROPERTY = "bs:facing";
export const SHELF_COMPONENT_ID = "bs:shelf_logic";

export const POWERED_STATE = "bs:powered";
export const FACING_STATE = "minecraft:cardinal_direction";
export const COMPARATOR_SIGNAL_STATE = "bs:comparator_signal";
export const COMPARATOR_FACES_STATE = "bs:comparator_faces";

/** Items per shelf (same as vanilla). */
export const SLOT_COUNT = 3;
/** Maximum number of powered shelves linked side by side. */
export const MAX_CONNECTED = 3;
/** Hotbar size. */
export const HOTBAR_SIZE = 9;

/**
 * Distance from the block center to the item, toward the front (in blocks).
 * Negative = toward the back. The shelf sits against the back of the block
 * (interior at z 4..7 px), so the item sits ~0.34 behind the center.
 * If the item looks off in depth, adjust only this value.
 */
export const ITEM_FRONT_OFFSET = -0.18;
/** Height of the display entity inside the block (0 = block floor). */
export const ITEM_HEIGHT = 0.5;

export const SOUND_ADD = "block.itemframe.add_item";
export const SOUND_REMOVE = "block.itemframe.remove_item";

/** Dynamic property key (block entity) that stores the entity id of each slot. */
export const slotKey = (slot: number) => `bs:slot_${slot}`;

/**
 * Text the action bar must START with so the resource-pack UI draws it as an info panel
 * (same trick as the engineer's goggles). Change it to the prefix your own panel UI listens for.
 */
export const INFO_PANEL_PREFIX = 'screen.create';
/** Ticks between panel refreshes while looking at a shelf. */
export const INFO_PANEL_INTERVAL = 4;
/** How far (blocks) a player can be and still get the panel. */
export const INFO_PANEL_RANGE = 8;
