# Fix Scores
scoreboard players set @s ALIVE 0
scoreboard players set @s HEALTH 0
scoreboard players set @s HEALTH_S 0

# Set to spectator mode
gamemode adventure @s
effect @s invisibility 999999 1 true
effect @s resistance 999999 255 true
effect @s fire_resistance 999999 1 true
effect @s water_breathing 999999 1 true
effect @s saturation 999999 255 true
effect @s weakness 999999 255 true
effect @s slow_falling 999999 10 true

# Clear inventory
clear @s

# Lock inventory
give @s fnt:nothing 36 0 {"item_lock": {"mode": "lock_in_slot"}}

function player/spectator_flight