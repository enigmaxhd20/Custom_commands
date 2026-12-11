import { Block, BlockCustomComponent, system } from "@minecraft/server";

interface WaterUpdateParams {
  state: string;
}

const MAX_WATER = 256; // acima disso (lago, oceano) não mexe
const RESTORE_DELAY = 10; // ticks

const isWater = (b: Block): boolean =>
  b.typeId === "minecraft:water" || b.typeId === "minecraft:flowing_water";

const around = (b: Block): (Block | undefined)[] => [
  b.north(),
  b.south(),
  b.east(),
  b.west(),
  b.above(),
  b.below(),
];

// Segue a água ligada ao alçapão até achar tudo, inclusive as fontes
function findWater(start: Block): Block[] {
  const found: Block[] = [];
  const seen = new Set<string>();
  const queue: Block[] = [start];

  while (queue.length > 0 && found.length <= MAX_WATER) {
    for (const n of around(queue.shift()!)) {
      if (!n || !isWater(n)) continue;

      const key = `${n.x},${n.y},${n.z}`;
      if (seen.has(key)) continue;

      seen.add(key);
      found.push(n);
      queue.push(n);
    }
  }

  return found;
}

// Tira toda a água ligada e repõe as fontes
function resetWater(block: Block): void {
  if (block.isWaterlogged) block.setWaterlogged(false);

  const water = findWater(block);
  if (water.length > MAX_WATER) return;

  const sources = water.filter((b) => b.permutation.getState("liquid_depth") === 0);
  for (const b of water) b.setType("minecraft:air");

  system.runTimeout(() => {
    for (const source of sources) {
      if (source.isValid && source.isAir) source.setType("minecraft:flowing_water");
    }
  }, RESTORE_DELAY);
}

const waterUpdateComponent: BlockCustomComponent = {
  onBlockStateChange({ block, previousPermutation }, { params }) {
    const { state } = params as WaterUpdateParams;
    const before = previousPermutation.getAllStates()[state];
    const after = block.permutation.getAllStates()[state];
    if (before === after) return;

    system.run(() => {
      if (block.isValid) resetWater(block);
    });
  },
};

system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
  blockComponentRegistry.registerCustomComponent("bs:water_update", waterUpdateComponent);
});
