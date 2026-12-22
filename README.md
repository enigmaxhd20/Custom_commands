# Custom Commands

A Minecraft Bedrock addon that lets you save commands and teleport locations in a game interface, organize them, and run them with custom commands.

The project uses [Regolith](https://regolith.dev/) to compile TypeScript scripts, generate the final behavior and resource pack files, and export the addon to Minecraft Bedrock Edition.

## Features

- Main menu accessible through `/bs:menu`.
- Create chat commands containing multiple commands separated by `;`.
- Create teleport locations with a name, category, coordinates, and dimension.
- View all saved entries and areas grouped by category.
- Run entries as a player or through command blocks.
- Restrict entry creation and deletion to operators.
- Allow or block individual entries from running without a player.
- Generate an `.mcaddon` package and export it to Minecraft.

## Prerequisites

- Minecraft Bedrock Edition with support for the addon API version used by this project.
- Minecraft installed from the Microsoft Store or another installation that provides a `com.mojang` folder.
- Node.js 20 or later.
- Regolith installed and available in `PATH`.
- Cheats enabled in the world.

Install the project dependencies:

```powershell
npm install
```

Development dependencies and filters can also be managed with npm or Bun, provided the project files are preserved.

## Usage

1. Open the world with cheats enabled.
2. Run `/bs:menu`.
3. Operators can create commands or teleport locations.
4. Use **View commands** to list and run entries.
5. Use **Saved areas** to browse areas organized by category.

In the command creation menu, separate multiple commands with semicolons:

```text
gamemode creative
tp @s 100 65 100
time set day
```

Names have whitespace removed and are converted to underscore-separated names so they can be used as arguments, for example `safe_zone`.

## Commands

### `/bs:menu`

Opens the menu for the player who runs the command.

- Available only to players.
- Requires cheats.
- Regular players can view and execute entries.
- Only operators can create and delete entries.

### `/bs:run <name> [target]`

Runs a saved entry.

```text
/bs:run safe_zone
/bs:run safe_zone @p
/bs:run set_creative @a
```

- When no target is specified, commands run for the player who invoked the entry.
- Teleports require a target when the command is run outside a player context.
- Enable **Allow command block** when saving an entry to allow execution from command blocks or the console.
- Teleport entries run through command blocks require a valid target.

## Development

Run Regolith profiles from the project root:

```powershell
regolith run default
regolith run test
regolith run build-dev
regolith run bundle
regolith run package
regolith run release
```

### Available Profiles

| Profile | Purpose |
|---|---|
| `default` | Compiles scripts and exports the packs to Minecraft. |
| `test` | Compiles scripts and runs type checking. |
| `build-dev` | Builds a development version with source maps and exports it to Minecraft. |
| `bundle` | Creates an optimized, bundled `.mcaddon` package and exports it to Minecraft. |
| `package` | Compiles scripts and generates the `.mcaddon` package. |
| `release` | Distribution profile based on compilation and packaging. |
| `generate_uncraft` | Generates uncrafting recipes from existing recipes. |

The `bundle` profile also generates pack contents and removes auxiliary metadata before packaging.

## Structure

```text
packs/
  BP/                 Behavior pack
  RP/                 Resource pack
  data/
    gametests/
      src/            TypeScript script source code
filters/              Local Regolith filters
build/                Generated packages
config.json           Pack and profile configuration
package.json          Node.js dependencies
```

## Generated Files

Packaging output is written to `build/`:

- `Custom commands-1.0.0.mcaddon`
- `.mctemplate` files when a world template is configured and world-template export is enabled

The `build/` directory can be removed and recreated by the build process.

## Persistence

Saved commands and areas are stored in a dynamic world property using the key:

```text
bs:custom_commands
```

The data remains associated with the world in which it was created.

## License

This project is licensed under the [GNU General Public License v3](LICENSE).
