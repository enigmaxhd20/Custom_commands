# Fix Scores
tag @s remove spectator
scoreboard players set @s ALIVE 1

# Remove spectator mode
clear @s
effect @s clear
function player/revive_flight

# Teleport to above UHC Building
tp @s @e[name=UHCBUILDING]