import type { CustomComponentParameters } from '@minecraft/server';

/**
 * Parâmetros do componente no JSON do bloco:
 *
 * "bs:shelf_logic": {
 *     "hoppers": true,       // funis colocam e tiram itens da prateleira
 *     "hopper_amount": 1,    // itens movidos por funil a cada ciclo
 *     "comparator": true     // emite sinal para comparadores
 * }
 *
 * O intervalo do ciclo dos funis é o "minecraft:tick" do bloco (vanilla: 8 ticks).
 */
export interface ShelfConfig {
  hoppers: boolean;
  hopper_amount: number;
  comparator: boolean;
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
  };
}
