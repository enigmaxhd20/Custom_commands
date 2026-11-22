import {
  CommandPermissionLevel,
  CustomCommandOrigin,
  CustomCommandParamType,
  CustomCommandResult,
  CustomCommandStatus,
  Entity,
  Player,
  system,
  world,
  type VirtualContainer,
} from "@minecraft/server";

/** In-memory registry: name -> container */
export const virtualContainers = new Map<string, VirtualContainer>();

function fail(message: string): CustomCommandResult {
  return { status: CustomCommandStatus.Failure, message };
}

/** Lists the existing containers, one per line. */
function formatList(): string {
  if (virtualContainers.size === 0) return "No containers exist.";
  const lines: string[] = [];
  for (const [name, container] of virtualContainers) {
    const title = container.title ? `"${container.title}"` : "no title";
    lines.push(`- ${name}: ${container.size} slots, ${title}, ${container.getViewers().length} viewer(s)`);
  }
  return `Existing containers (${virtualContainers.size}):\n${lines.join("\n")}`;
}

/** Sends a message to whoever ran the command (players only), else to the world. */
function notify(origin: CustomCommandOrigin, message: string): void {
  const source = origin.sourceEntity;
  if (source instanceof Player && source.isValid) source.sendMessage(message);
  else world.sendMessage(message);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function createContainer(
  origin: CustomCommandOrigin,
  size: number,
  name: string,
  title?: string,
  open?: boolean,
  target?: Player[],
): CustomCommandResult {
  if (virtualContainers.has(name)) return fail(`Container "${name}" already exists`);

  const viewers: Player[] =
    target && target.length > 0
      ? target
      : origin.sourceEntity instanceof Player
        ? [origin.sourceEntity]
        : [];

  // Commands run in read-only mode and create() is not allowed there, so the
  // real creation happens on the next tick. Size limits are enforced by the
  // engine itself: if it rejects the size, the error is sent to the executor.
  system.run(() => {
    if (virtualContainers.has(name)) {
      notify(origin, `§cContainer "${name}" already exists`);
      return;
    }

    let container: VirtualContainer;
    try {
      container = world.virtualContainerManager.create({ size, title: title ?? name });
    } catch (e) {
      notify(origin, `§cFailed to create "${name}" (${size} slots): ${errorText(e)}`);
      return;
    }

    virtualContainers.set(name, container);
    notify(origin, `§aContainer "${name}" created (${size} slots)`);

    if (open) {
      for (const player of viewers) {
        try {
          container.open(player);
        } catch (e) {
          notify(origin, `§cCould not open "${name}" for ${player.name}: ${errorText(e)}`);
        }
      }
    }
  });

  return {
    status: CustomCommandStatus.Success,
    message: `Creating container "${name}" (${size} slots)...`,
  };
}

function openContainer(
  origin: CustomCommandOrigin,
  name: string,
  targets: Entity[],
): CustomCommandResult {
  const container = virtualContainers.get(name);
  if (!container) {
    return fail(`Container "${name}" does not exist.\n${formatList()}`);
  }

  // Only players can have a container screen; skip other entities.
  const players = targets.filter((e): e is Player => e instanceof Player);
  if (players.length === 0) return fail("No valid players matched the selector");

  system.run(() => {
    for (const player of players) {
      try {
        container.open(player);
      } catch (e) {
        notify(origin, `§cCould not open "${name}" for ${player.name}: ${errorText(e)}`);
      }
    }
  });

  return {
    status: CustomCommandStatus.Success,
    message: `Opening "${name}" for ${players.length} player(s)`,
  };
}

function listContainers(): CustomCommandResult {
  return { status: CustomCommandStatus.Success, message: formatList() };
}

system.beforeEvents.startup.subscribe((init) => {
  init.customCommandRegistry.registerCommand(
    {
      name: "bs:createcontainer",
      description: "Creates a virtual container",
      permissionLevel: CommandPermissionLevel.GameDirectors,
      mandatoryParameters: [
        { name: "size", type: CustomCommandParamType.Integer },
        { name: "name", type: CustomCommandParamType.String },
      ],
      optionalParameters: [
        { name: "title", type: CustomCommandParamType.String },
        { name: "open", type: CustomCommandParamType.Boolean },
        { name: "target", type: CustomCommandParamType.PlayerSelector },
      ],
    },
    createContainer,
  );

  init.customCommandRegistry.registerCommand(
    {
      name: "bs:opencontainer",
      description: "Opens a virtual container for the selected players",
      permissionLevel: CommandPermissionLevel.GameDirectors,
      mandatoryParameters: [
        { name: "name", type: CustomCommandParamType.String },
        { name: "target", type: CustomCommandParamType.EntitySelector },
      ],
    },
    openContainer,
  );

  init.customCommandRegistry.registerCommand(
    {
      name: "bs:listcontainers",
      description: "Lists the existing virtual containers",
      permissionLevel: CommandPermissionLevel.GameDirectors,
    },
    listContainers,
  );
});
