import { system, world, DisplaySlotId } from '@minecraft/server';

try {
  const SCOREBOARD_ID = 'statistics';
  const SCOREBOARD_NAME = '%stats.title';
  const TICK_RATE = 10;
  const DEATH_KEY = 'deathCount';

  // chaves de lang + nome do jogador (cada jogador precisa de uma linha própria)
  const speedLabel = (name: string) => `%stats.velocity ${name}`;
  const deathLabel = (name: string) => `%stats.deaths ${name}`;

  const afterWorldEvents = world.afterEvents as any;

  afterWorldEvents.worldLoad?.subscribe(() => {
    const objective =
      world.scoreboard.getObjective(SCOREBOARD_ID) ??
      world.scoreboard.addObjective(SCOREBOARD_ID, SCOREBOARD_NAME);

    world.scoreboard.setObjectiveAtDisplaySlot(DisplaySlotId.Sidebar, {
      objective,
    });

    console.warn('Speed recording event activated');

    system.runInterval(() => {
      for (const player of world.getAllPlayers()) {
        const deaths = Number(player.getDynamicProperty(DEATH_KEY) ?? 0);
        objective.setScore(deathLabel(player.name), deaths);

        const showVelocity = player.getDynamicProperty('speed_show') ?? false;
        const showSecondary =
          player.getDynamicProperty('speed_show_s') ?? false;
        const decimalPlaces = Number(
          player.getDynamicProperty('speed_decimal_place') ?? 2,
        );
        const useScoreboard = player.getDynamicProperty('speed_score') ?? false;

        const participant = speedLabel(player.name);

        if (!showVelocity && !showSecondary) {
          if (useScoreboard) objective.removeParticipant(participant);
          continue;
        }

        const velocity = player.getVelocity();
        const speed = Math.sqrt(
          velocity.x ** 2 + velocity.y ** 2 + velocity.z ** 2,
        );

        if (useScoreboard) {
          objective.setScore(
            participant,
            Math.round(speed * 10 ** decimalPlaces),
          );
          continue;
        }

        if (speed <= 0.001) continue;
        player.onScreenDisplay.setActionBar({
          rawtext: [
            { translate: 'stats.speed', with: [speed.toFixed(decimalPlaces)] },
          ],
        });
      }
    }, TICK_RATE);
  });
} catch (error) {
  console.error('Error initializing velocity statistics:', error);
}
