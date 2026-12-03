import {
  system,
  world,
  EquipmentSlot,
  GameMode,
  type Block,
  type BlockPermutation,
  type BlockComponentEntityEvent,
  type BlockComponentTickEvent,
  type Dimension,
  type Vector3,
  type BlockComponentPlayerInteractEvent,
  type BlockComponentRandomTickEvent,
  type BlockCustomComponent,
  type CustomComponentParameters,
} from '@minecraft/server';

const cropGrowthComponentName = 'bs:crop_growth';

type BlockStateName = Parameters<BlockPermutation['getState']>[0];

interface CropGrowthParams {
  growth_state: BlockStateName;
  max_growth: number;
  min_light_level: number;
  growth_on_fertilize: [number, number];
  farmland_search_range: number;
  farmland_speed_modifier: number;
  farmland_moisture_speed_modifier: number;
  neighboring_farmland_speed_multiplier: number;
  crowding_speed_multiplier: number;

  // Opcionais
  eater_types?: string[]; // quais mobs podem comer; padrão ["*"] = qualquer um que dispare o evento
  eat_growth_amount?: number; // estágios perdidos por mordida (padrão 1)
  eat_destroys_at_zero?: boolean; // destrói se comida no estágio 0 (padrão true)
  eat_events?: string[]; // eventos de entidade que comem (padrão ["bs:eat"])
  fertilize_events?: string[]; // eventos de entidade que fertilizam (padrão ["bs:fertilize"])
  break_in_darkness?: boolean; // quebra com luz 0 (padrão true; false desativa)
}

interface DispenserEntry {
  dimension: Dimension;
  location: Vector3;
  wasTriggered: boolean;
}

const BONE_MEAL = 'minecraft:bone_meal';
const RAPID_FERTILIZER = 'minecraft:rapid_fertilizer'; // Super Fertilizante (Minecraft Education)
const DISPENSER = 'minecraft:dispenser';

// Índice = estado "facing_direction" do ejetor
const FACING: Vector3[] = [
  { x: 0, y: -1, z: 0 }, // baixo
  { x: 0, y: 1, z: 0 }, // cima
  { x: 0, y: 0, z: -1 }, // norte
  { x: 0, y: 0, z: 1 }, // sul
  { x: -1, y: 0, z: 0 }, // oeste
  { x: 1, y: 0, z: 0 }, // leste
];

function getParams(parameters: CustomComponentParameters): CropGrowthParams {
  return parameters.params as CropGrowthParams;
}

function getNumberState(
  block: Block,
  stateName: BlockStateName,
): number | undefined {
  const value = block.permutation.getState(stateName);
  return typeof value === 'number' ? value : undefined;
}

function playFertilizeEffects(block: Block): void {
  const location = block.center();
  block.dimension.playSound('item.bone_meal.use', location);
  block.dimension.spawnParticle('minecraft:crop_growth_emitter', location);
}

// Usada pelo jogador, ejetor e entidades. Retorna false se já está no máximo.
function fertilize(
  block: Block,
  params: CropGrowthParams,
  instant: boolean,
): boolean {
  const growth = getNumberState(block, params.growth_state) ?? 0;
  if (growth >= params.max_growth) return false;

  const [min, max] = params.growth_on_fertilize;
  const next = instant
    ? params.max_growth
    : Math.min(growth + randomInt(min, max), params.max_growth);

  block.setPermutation(block.permutation.withState(params.growth_state, next));
  playFertilizeEffects(block);
  return true;
}

// Quebra o bloco soltando o loot
function destroyCrop(block: Block): void {
  const { x, y, z } = block.location;
  block.dimension.runCommand(`setblock ${x} ${y} ${z} air destroy`);
}

// Mob comendo a plantação (como o coelho com a cenoura). Respeita mobGriefing.
function eatCrop(block: Block, params: CropGrowthParams): void {
  if (!world.gameRules.mobGriefing) return;

  const growth = getNumberState(block, params.growth_state);
  if (growth === undefined) return;

  if (growth <= 0) {
    if (params.eat_destroys_at_zero ?? true) destroyCrop(block);
    return;
  }

  const next = Math.max(growth - (params.eat_growth_amount ?? 1), 0);
  block.setPermutation(block.permutation.withState(params.growth_state, next));
  block.dimension.playSound('dig.grass', block.center());
}

// Retorna undefined quando a luz não pode ser lida
function getLight(block: Block): number | undefined {
  try {
    return block.getLightLevel();
  } catch {
    return undefined;
  }
}

// Retorna true se a plantação foi destruída por falta de luz
function breakIfDark(block: Block, params: CropGrowthParams): boolean {
  if (!(params.break_in_darkness ?? true)) return false;
  if (getLight(block) !== 0) return false;

  destroyCrop(block);
  return true;
}

// ---------------------------------------------------------------------------
// Ejetor
// ---------------------------------------------------------------------------

// Ejetores virados para uma plantação. Registrados pelo tick do bloco e
// verificados a cada tick para não perder pulsos curtos de redstone.
const dispensers = new Map<string, DispenserEntry>();

function watchDispensers(crop: Block): void {
  FACING.forEach((dir, facing) => {
    const neighbor = crop.offset({ x: -dir.x, y: -dir.y, z: -dir.z });
    if (neighbor?.typeId !== DISPENSER) return;
    if (neighbor.permutation.getState('facing_direction') !== facing) return;

    const { x, y, z } = neighbor.location;
    const key = `${neighbor.dimension.id}:${x},${y},${z}`;
    if (dispensers.has(key)) return;

    dispensers.set(key, {
      dimension: neighbor.dimension,
      location: neighbor.location,
      wasTriggered: neighbor.permutation.getState('triggered_bit') === true,
    });
  });
}

function dispenseFertilizer(
  dispenser: Block,
  crop: Block,
  params: CropGrowthParams,
): void {
  const container = dispenser.getComponent('minecraft:inventory')?.container;
  if (!container) return;

  // Só age se o ejetor tiver apenas fertilizantes; com outros itens,
  // o jogo pode já ter disparado um deles neste mesmo pulso
  let fertilizerSlot: number | undefined;
  for (let slot = 0; slot < container.size; slot++) {
    const item = container.getItem(slot);
    if (!item) continue;
    if (item.typeId !== BONE_MEAL && item.typeId !== RAPID_FERTILIZER) return;
    fertilizerSlot ??= slot;
  }
  if (fertilizerSlot === undefined) return;

  const item = container.getItem(fertilizerSlot)!;
  if (!fertilize(crop, params, item.typeId === RAPID_FERTILIZER)) return;

  if (item.amount > 1) {
    item.amount--;
    container.setItem(fertilizerSlot, item);
  } else {
    container.setItem(fertilizerSlot, undefined);
  }
}

system.runInterval(() => {
  for (const [key, entry] of dispensers) {
    try {
      const block = entry.dimension.getBlock(entry.location);
      if (block?.typeId !== DISPENSER) {
        dispensers.delete(key);
        continue;
      }

      const facing = block.permutation.getState('facing_direction') as number;
      const crop = block.offset(FACING[facing]);
      const component = crop?.getComponent(cropGrowthComponentName) as any;
      if (!crop || !component) {
        dispensers.delete(key);
        continue;
      }

      const triggered = block.permutation.getState('triggered_bit') === true;
      if (triggered && !entry.wasTriggered) {
        dispenseFertilizer(
          block,
          crop,
          getParams(component.customComponentParameters),
        );
      }
      entry.wasTriggered = triggered;
    } catch {
      // Chunk descarregado: o tick do bloco registra de novo depois
      dispensers.delete(key);
    }
  }
});

const BlockCropGrowthComponent: BlockCustomComponent = {
  onRandomTick(
    { block }: BlockComponentRandomTickEvent,
    parameters: CustomComponentParameters,
  ): void {
    const params = getParams(parameters);

    const growthState = params.growth_state;
    const maxGrowth = params.max_growth;
    const minLightLevel = params.min_light_level;

    if (breakIfDark(block, params)) return;

    const light = getLight(block);
    if (light === undefined || light < minLightLevel) return;

    const { permutation } = block;

    const growth = getNumberState(block, growthState) ?? maxGrowth;

    if (growth >= maxGrowth) return;

    if (!randomShouldCropGrow(block, params)) return;

    block.setPermutation(permutation.withState(growthState, growth + 1));
  },

  onPlayerInteract(
    { block, player }: BlockComponentPlayerInteractEvent,
    parameters: CustomComponentParameters,
  ): void {
    if (!player) return;

    const equippable = player.getComponent('minecraft:equippable');
    if (!equippable) return;

    const mainhand = equippable.getEquipmentSlot(EquipmentSlot.Mainhand);
    if (!mainhand.hasItem()) return;

    const hasBoneMeal = mainhand.typeId === BONE_MEAL; // Jogador segurando Farinha de Osso
    const hasRapidFertilizer = mainhand.typeId === RAPID_FERTILIZER;

    if (!hasBoneMeal && !hasRapidFertilizer) return;

    const isCreative = player.getGameMode() === GameMode.Creative; // Jogador no modo criativo

    // Não gasta o item se a plantação já está no máximo
    if (
      !fertilize(block, getParams(parameters), hasRapidFertilizer || isCreative)
    )
      return;

    // Decrementa a pilha de itens quando o jogador não está no modo criativo
    if (!isCreative) {
      if (mainhand.amount > 1) mainhand.amount--;
      else mainhand.setItem(undefined);
    }
  },

  // Uma entidade disparou um evento neste bloco
  onEntity(
    { block, name, entitySource }: BlockComponentEntityEvent,
    parameters: CustomComponentParameters,
  ): void {
    const params = getParams(parameters);

    if ((params.eat_events ?? ['bs:eat']).includes(name)) {
      const eaters = params.eater_types ?? ['*'];
      if (
        !eaters.includes('*') &&
        (!entitySource || !eaters.includes(entitySource.typeId))
      )
        return;
      eatCrop(block, params);
    } else if ((params.fertilize_events ?? ['bs:fertilize']).includes(name)) {
      fertilize(block, params, false);
    }
  },

  // Requer "minecraft:tick" no JSON do bloco
  onTick(
    { block }: BlockComponentTickEvent,
    parameters: CustomComponentParameters,
  ): void {
    const params = getParams(parameters);

    if (breakIfDark(block, params)) return;

    watchDispensers(block);
  },
};

system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
  blockComponentRegistry.registerCustomComponent(
    cropGrowthComponentName,
    BlockCropGrowthComponent,
  );
});

/**
 * @param min O inteiro mínimo
 * @param max O inteiro máximo
 * @returns Um inteiro aleatório entre `min` e `max` (inclusivo)
 */
function randomInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function randomShouldCropGrow(
  crop: Block,
  growthParams: CropGrowthParams,
): boolean {
  const growthSpeed = getGrowthSpeed(crop, growthParams);
  const growthChanceRange = Math.floor(25 / growthSpeed);

  return randomInt(0, growthChanceRange) === 0;
}

/**
 * @param crop O bloco do qual se quer obter a velocidade de crescimento
 * @returns Um número representando a velocidade de crescimento da plantação
 */
function getGrowthSpeed(crop: Block, growthParams: CropGrowthParams): number {
  let speed = 1;

  // Aumenta a velocidade conforme os blocos de terra arada próximos e sua umidade
  for (const farmland of getFarmlandIterator(
    crop,
    growthParams.farmland_search_range,
  )) {
    let speedModifier = growthParams.farmland_speed_modifier;

    const moisture = getNumberState(farmland, 'moisturized_amount') ?? 0;
    if (moisture > 0) {
      speedModifier += growthParams.farmland_moisture_speed_modifier;
    }

    const isDirectlyBelowCrop = farmland.x === crop.x && farmland.z === crop.z;
    if (!isDirectlyBelowCrop) {
      speedModifier *= growthParams.neighboring_farmland_speed_multiplier;
    }

    speed += speedModifier;
  }
  if (isCrowded(crop)) {
    speed *= growthParams.crowding_speed_multiplier;
  }

  return speed;
}

/**
 * @param crop A plantação
 * @param searchRange Deslocamento máximo em cada direção dos eixos X e Z onde pode haver terra arada
 * @returns Um gerador que percorre cada bloco de terra arada na área abaixo da plantação
 */
function* getFarmlandIterator(
  crop: Block,
  searchRange: number,
): Generator<Block, void, undefined> {
  for (let x = -searchRange; x <= searchRange; x++) {
    for (let z = -searchRange; z <= searchRange; z++) {
      const block = crop.offset({ x, y: -1, z });

      if (block?.typeId === 'minecraft:farmland') yield block;
    }
  }
}

/**
 * @param crop A plantação
 * @returns Se existem plantações do mesmo tipo ao redor
 */
function isCrowded(crop: Block): boolean {
  const northBlock = crop.north();
  const southBlock = crop.south();
  const westBlock = crop.west();
  const eastBlock = crop.east();

  const isEnclosed =
    (westBlock?.typeId === crop.typeId || eastBlock?.typeId === crop.typeId) &&
    (northBlock?.typeId === crop.typeId || southBlock?.typeId === crop.typeId);

  if (isEnclosed) return true;

  const isCropDiagonallyAdjacent =
    northBlock?.west()?.typeId === crop.typeId ||
    northBlock?.east()?.typeId === crop.typeId ||
    southBlock?.west()?.typeId === crop.typeId ||
    southBlock?.east()?.typeId === crop.typeId;

  return isCropDiagonallyAdjacent;
}
