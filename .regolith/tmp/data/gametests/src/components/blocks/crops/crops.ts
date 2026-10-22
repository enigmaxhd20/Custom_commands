import {
    system,
    EquipmentSlot,
    GameMode,
    type Block,
    type BlockPermutation,
    type BlockComponentPlayerInteractEvent,
    type BlockComponentRandomTickEvent,
    type BlockCustomComponent,
    type CustomComponentParameters,
} from "@minecraft/server";

const cropGrowthComponentName = "bs:crop_growth";

type BlockStateName = Parameters<BlockPermutation["getState"]>[0];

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
}


function getParams(parameters: CustomComponentParameters): CropGrowthParams {
    return parameters.params as CropGrowthParams;
}

function getNumberState(block: Block, stateName: BlockStateName): number | undefined {
    const value = block.permutation.getState(stateName);
    return typeof value === "number" ? value : undefined;
}

const BlockCropGrowthComponent: BlockCustomComponent = {
    onRandomTick({ block }: BlockComponentRandomTickEvent, parameters: CustomComponentParameters): void {
        const params = getParams(parameters);

        const growthState = params.growth_state;
        const maxGrowth = params.max_growth;
        const minLightLevel = params.min_light_level;

        if (block.getLightLevel() < minLightLevel) return;

        const { permutation } = block;

        const growth = getNumberState(block, growthState) ?? maxGrowth;

        if (growth >= maxGrowth) return;

        if (!randomShouldCropGrow(block, params)) return;

        block.setPermutation(permutation.withState(growthState, growth + 1));
    },

    onPlayerInteract(
        { block, dimension, player }: BlockComponentPlayerInteractEvent,
        parameters: CustomComponentParameters
    ): void {
        if (!player) return;

        const params = getParams(parameters);

        const equippable = player.getComponent("minecraft:equippable");
        if (!equippable) return;

        const mainhand = equippable.getEquipmentSlot(EquipmentSlot.Mainhand);
        if (!mainhand.hasItem()) return;

        const hasBoneMeal = mainhand.typeId === "minecraft:bone_meal"; // Jogador segurando Farinha de Osso
        const hasRapidFertilizer = mainhand.typeId === "minecraft:rapid_fertilizer"; // Super Fertilizante (Minecraft Education)

        if (!hasBoneMeal && !hasRapidFertilizer) return;

        const isCreative = player.getGameMode() === GameMode.Creative; // Jogador no modo criativo

        const growthState = params.growth_state;
        const [minGrowth, maxFertilizeGrowth] = params.growth_on_fertilize;
        const maxGrowth = params.max_growth;

        const { permutation } = block;

        if (hasRapidFertilizer || isCreative) {
            block.setPermutation(permutation.withState(growthState, maxGrowth));
        } else {
            let growth = getNumberState(block, growthState) ?? 0;
            growth += randomInt(minGrowth, maxFertilizeGrowth); // Quantidade aleatória dentro do intervalo "growth_on_fertilize"
            growth = Math.min(growth, maxGrowth); // Impede que ultrapasse o máximo
            block.setPermutation(permutation.withState(growthState, growth));
        }

        // Decrementa a pilha de itens quando o jogador não está no modo criativo
        if (!isCreative) {
            if (mainhand.amount > 1) mainhand.amount--;
            else mainhand.setItem(undefined);
        }

        // Efeitos
        const effectLocation = block.center();
        dimension.playSound("item.bone_meal.use", effectLocation);
        dimension.spawnParticle("minecraft:crop_growth_emitter", effectLocation);
    },
};

system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
    blockComponentRegistry.registerCustomComponent(cropGrowthComponentName, BlockCropGrowthComponent);
});

/**
 * @param min O inteiro mínimo
 * @param max O inteiro máximo
 * @returns Um inteiro aleatório entre `min` e `max` (inclusivo)
 */
function randomInt(min: number, max: number): number {
    return min + Math.floor(Math.random() * (max - min + 1));
}

function randomShouldCropGrow(crop: Block, growthParams: CropGrowthParams): boolean {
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
    for (const farmland of getFarmlandIterator(crop, growthParams.farmland_search_range)) {
        let speedModifier = growthParams.farmland_speed_modifier;

        const moisture = getNumberState(farmland, "moisturized_amount") ?? 0;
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
function* getFarmlandIterator(crop: Block, searchRange: number): Generator<Block, void, undefined> {
    for (let x = -searchRange; x <= searchRange; x++) {
        for (let z = -searchRange; z <= searchRange; z++) {
            const block = crop.offset({ x, y: -1, z });

            if (block?.typeId === "minecraft:farmland") yield block;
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
