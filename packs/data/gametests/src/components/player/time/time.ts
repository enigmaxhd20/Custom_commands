import { system, world,Player } from '@minecraft/server';
import { GameTime } from '../../../class/world-clock/getTimeWorld.js';
import { hud } from '../../../class/title/hud_screen/hud_title.js';

const FIELD = 'time'; // must exist in hud_fields.json as { "key": "time", "kind": "text", "width": 5 }
const WIDTH = 5; // "HH:MM"
const show = (player: Player, text: string): void => {
  hud.set(player, FIELD, text);
};
const hide = (player: Player): void => {
  hud.set(player, FIELD, undefined);
};
// Logged once when this file is loaded: if it never shows up in the content log,
// the file is not being imported by the main entry point.
console.warn('[time_hud] loaded');

// Fallback if GameTime fails: world.getTimeOfDay() goes from 0 to 23999, where 0 = 06:00.
const fallback24h = (): string => {
  const ticks = world.getTimeOfDay();
  const hour = (Math.floor(ticks / 1000) + 6) % 24;
  const minute = Math.floor(((ticks % 1000) * 60) / 1000);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
};

let warnedError = false;

const currentTime = (): string => {
  let text: string;
  try {
    text = String(GameTime.format24h()).trim();
  } catch (error) {
    if (!warnedError) {
      warnedError = true;
      console.warn(
        `[time_hud] GameTime.format24h failed, using the world time instead: ${error}`,
      );
    }
    text = fallback24h();
  }
  // "9:30" -> "09:30"; anything longer than the field is cut
  return text.padStart(WIDTH, '0').slice(0, WIDTH);
};

system.runInterval(() => {
  const timeString = currentTime();
  for (const player of world.getAllPlayers()) {
    let enablad: boolean =
      (player.getDynamicProperty('time_show') as boolean) ?? true;
    if (enablad) {
     show(player,timeString)
    } else {
      hide(player)
    }
  }
}, 15);
