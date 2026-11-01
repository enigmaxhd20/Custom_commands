import { world, system } from '@minecraft/server';

const DUCK_ID = 'bs:duck';
const DIMS = ['overworld', 'nether', 'the_end'];
const MAX_FALL = -0.06; // blocks/tick; lower = faster fall allowed

system.runInterval(() => {
  for (const dim of DIMS) {
    for (const duck of world.getDimension(dim).getEntities({ type: DUCK_ID })) {
      if (!duck.isValid || duck.isOnGround || duck.isInWater) continue;

      duck.addEffect('slow_falling', 20, {
        amplifier: 0,
        showParticles: false,
      });

      // Extra brake: cancel fall speed beyond MAX_FALL.
      if (duck.getVelocity().y < MAX_FALL) {
        duck.applyImpulse({ x: 0, y: 0.04, z: 0 });
      }
    }
  }
}, 2);
