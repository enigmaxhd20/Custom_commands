import type { Vector3 } from "@minecraft/server";

export enum State { Closed = 0, Opening = 1, Open = 2, Closing = 3 }
export type Direction = "up" | "down" | "north" | "south" | "east" | "west";
export type RedstoneMode = "off" | "follow" | "toggle" | "pulse";
export type AccessMode = "public" | "owner" | "key";
export type Cause = "container" | "player" | "redstone" | "proximity" | "timer" | "pair" | "command";

export interface Config {
  entity: string;
  parts: number;
  direction: Direction;
  open_ticks: number;
  close_ticks: number;
  auto_close_ticks: number;
  redstone: RedstoneMode;
  access: AccessMode;
  key_item: string;
  variant_tool: string;
  variants: number;
  model: number;
  skin: number;
  proximity_enter: number;
  proximity_exit: number;
  pair: boolean;
  /** Opens on interact (never toggles); a script closes it when the UI is left. */
  container: boolean;
  /** Drives bs:comparator_signal from the block inventory; can be disabled per component. */
  comparator: boolean;
  /** Emits the inventory signal directly to adjacent blocks; disabled unless explicitly enabled. */
  redstone_output: boolean;
  /** Toggle mode: a player cannot close a structure that another player opened. */
  keep_open: boolean;
  /** Connects with an adjacent identical structure (double chest). */
  connect: boolean;
  /** Slot count of the connected pair (1-54, capped by both containers together). */
  pair_slots: number;
  /** Model index used by the primary entity while connected. */
  pair_model: number;
  /** Title (or localization key) of the merged container screen. */
  pair_title: string;
  /** Emulates hoppers (native block containers ignore them). */
  hoppers: boolean;
  hopper_ticks: number;
  hopper_amount: number;
  /** Refuses to open when a solid block or a cat is above it, on either half of a pair (vanilla rule); set false to disable. */
  chest_obstruction: boolean;
  /** Item name (anvil) or name tag sets the container title. */
  rename: boolean;
  sound_open: string;
  sound_close: string;
  sound_locked: string;
  particle: string;
}

export interface Link {
  /** The primary owns the entity (centered between both blocks); the secondary is hidden. */
  role: "primary" | "secondary";
  other: string;
}

export interface BlockRecord {
  /** Stable id shared with the entity's and the block's dynamic property; does not change when the block moves. */
  uid?: string;
  /** Last model yaw read from the block; lets the entity be placed while the block is moving. */
  yaw?: number;
  /** Pushed by a piston: it stays a normal chest and never connects with another one. */
  solo?: boolean;
  /** Custom container title (renamed item or name tag). */
  title?: string;
  type: string;
  dim: string;
  parts: Vector3[];
  cfg: Config;
  owner?: string;
  locked: boolean;
  variant: number;
  state: State;
  link?: Link;
}
