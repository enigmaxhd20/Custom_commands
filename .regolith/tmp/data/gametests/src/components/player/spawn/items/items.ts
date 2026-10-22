import { world, system, Player ,RawMessage} from '@minecraft/server';
import { randomNumber } from '../../../generation/random_code/generation';
try {
  world.afterEvents.playerSpawn.subscribe((eventData) => {
    const player = eventData.player as Player;
    const { x, y, z } = player.location;
    const locationPlayer = `${x.toFixed(0)}, ${y.toFixed(0)}, ${z.toFixed(0)}`;
    const colorLocation:string = (player.getDynamicProperty('colorLocation')as string )?? '§5';
    //const spawnMessage = `${player.name ?? 'Player'} has spawned! in ${colorLocation}${locationPlayer}`;
    const spawnMessage:RawMessage = {
      translate:'bs.sendMessage.player.Spawn', with:[
        player.name ?? "Player", colorLocation,locationPlayer
      ]
    }
    player.sendMessage?.(spawnMessage);
    player.runCommand(
      '/execute as @s[hasitem={item=bs:profile,quantity=..0}] run give @s bs:profile',
    );
  });
} catch (error) {
  system.run(() => {
    console.error('Error in player spawn event:', error);
  });
}
