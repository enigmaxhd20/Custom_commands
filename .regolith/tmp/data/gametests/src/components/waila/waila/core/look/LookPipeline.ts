import { ItemStack, Player } from "@minecraft/server";

import entityIconAliases from "../../datasets/entityIconAliases.json";
import frameBlockIds from "../../datasets/frameBlockIds.json";
import iconAliases from "../../datasets/iconAliases.json";
import nameAliases from "../../datasets/nameAliases.json";
import { WailaSettingsValues, shouldDisplayFeature } from "../Settings";
import { InventoryMirror, IconSlotRequest } from "../InventoryMirror";
import {
	LookAtBlockInterface,
	LookAtEntityInterface,
	LookAtItemEntityInterface,
	LookAtObjectInterface,
} from "../../types/LookAtObjectInterface";
import {
	BlockRenderDataInterface,
	EntityRenderDataInterface,
	LookAtObjectMetadata,
} from "../../types/LookAtObjectMetadataInterface";
import { LookAtObjectTypeEnum as LookAtObjectType } from "../../types/LookAtObjectTypeEnum";
import { BlockHandler } from "../BlockHandler";
import { EntityHandler } from "../EntityHandler";
import WailaLogger from "../../utils/Logger";

const EMPTY_BLOCK_TOOL_ICONS = "zz,z;zz,z:";
const EMPTY_ENTITY_TAG_ICONS = ":zz,z;zz,z:";
const EMPTY_HEALTH_RENDERER = "yyyyyyyyyyyyyyyyyyyy";
const INT_HEALTH_RENDERER = "yxyyyyyyyyyyyyyyyyyy";
const EMPTY_ARMOR_RENDERER = "dddddddddd";



//#region Pipeline
export class LookPipeline {
	private readonly log = WailaLogger.get("LookPipeline");

	public assess(
		player: Player,
		lookAtObject: LookAtObjectInterface,
		settings: WailaSettingsValues,
	): LookAssessment {
		if (!lookAtObject.type || !lookAtObject.hitIdentifier || lookAtObject.hitIdentifier === "__r4ui:none") {
			return { hasTarget: false };
		}

		if (lookAtObject.type === LookAtObjectType.ENTITY) {
			const context = this.buildEntityContext(
				player,
				lookAtObject as LookAtEntityInterface,
				settings,
			);
			if (!context) return { hasTarget: false };

			const signaturePayload = {
				hit: context.hitIdentifier,
				sneaking: player.isSneaking,
				name: context.displayName,
				tagIcons: context.renderData.tagIcons,
				healthRenderer: context.renderData.healthRenderer,
				armorRenderer: context.renderData.armorRenderer,
				health: `${context.renderData.hp}/${context.renderData.maxHp}`,
				effects: context.renderData.effectsRenderer.effectString,
				itemContext: context.itemContextIdentifier ?? "",
				entityIconAlias: context.entityIconAlias ?? "",
			};

			return {
				hasTarget: true,
				signature: JSON.stringify(signaturePayload),
				context,
			};
		}

		if (lookAtObject.type === LookAtObjectType.TILE) {
			const context = this.buildBlockContext(player, lookAtObject as LookAtBlockInterface, settings);
			if (!context) return { hasTarget: false };

			const signaturePayload = {
				hit: lookAtObject.hitIdentifier,
				sneaking: player.isSneaking,
				name: context.displayName,
				toolIcons: context.renderData.toolIcons,
				blockStates: context.extendedInfoActive ? context.renderData.blockStates ?? "" : "",
				blockIconAlias: context.blockIconAlias ?? "",
				inventory: context.inventorySignature,
				overflow: context.renderData.inventoryOverflow ?? 0,
				frameItem: context.itemInsideFrameTranslationKey ?? "",
			};

			return {
				hasTarget: true,
				signature: JSON.stringify(signaturePayload),
				context,
			};
		}

		return { hasTarget: false };
	}

	public finalize(context: LookContext): LookResolution {
		if (context.type === LookAtObjectType.ENTITY) {
			return this.finalizeEntity(context as EntityLookContext);
		}
		return this.finalizeBlock(context as BlockLookContext);
	}

	private buildEntityContext(
		player: Player,
		lookAtObject: LookAtEntityInterface,
		settings: WailaSettingsValues,
	): EntityLookContext | undefined {
		const { entity } = lookAtObject;
		if (!entity || !entity.isValid) return undefined;

		const renderData = EntityHandler.createRenderData(
			entity,
			player,
			entity.typeId === "minecraft:player",
			settings,
		);

		const isSneaking = player.isSneaking;
		const showTags = shouldDisplayFeature(
			settings.entityTagsVisibility,
			isSneaking,
		);
		const showHealth = shouldDisplayFeature(
			settings.entityHealthVisibility,
			isSneaking,
		);

		if (!showTags) {
			renderData.tagIcons = EMPTY_ENTITY_TAG_ICONS;
		}

		if (!showHealth) {
			renderData.healthRenderer = EMPTY_HEALTH_RENDERER;
			renderData.armorRenderer = EMPTY_ARMOR_RENDERER;
			renderData.hp = 0;
			renderData.maxHp = 0;
		}
		if (renderData.maxHp > 0 && settings.alwaysDisplayEntityIntHealth) {
			renderData.healthRenderer = INT_HEALTH_RENDERER;
			renderData.intHealthDisplay = true;
		}

		let displayName = entity.localizationKey;
		let nameTagContextTranslationKey: string | undefined;
		let itemContextIdentifier: string | undefined;
		let itemStack: ItemStack | undefined;

		const entityNameTag = entity.nameTag;
		if (entityNameTag && entityNameTag.length > 0) {
			displayName = entityNameTag;
			nameTagContextTranslationKey = entity.localizationKey;
		} else if (entity.typeId === "minecraft:item") {
			const itemEntity = lookAtObject as LookAtItemEntityInterface;
			if (itemEntity.itemStack) {
				itemContextIdentifier = itemEntity.itemStack.typeId;
				itemStack = itemEntity.itemStack.clone();
			}
		}

		const hitNamespace = this.resolveNamespace(lookAtObject.hitIdentifier);

		return {
			type: LookAtObjectType.ENTITY,
			hitIdentifier: entity.typeId,
			namespace: hitNamespace,
			displayName,
			entity,
			renderData,
			nameTagContextTranslationKey,
			itemContextIdentifier,
			itemStack,
			entityIconAlias: this.resolveEntityIconAlias(entity),
			isPlayer: entity.typeId === "minecraft:player",
		};
	}

	private buildBlockContext(
		player: Player,
		lookAtObject: LookAtBlockInterface,
		settings: WailaSettingsValues,
	): BlockLookContext | undefined {
		const block = lookAtObject.block;
		if (!block) return undefined;

		const isSneaking = player.isSneaking;
		const includeInventory = shouldDisplayFeature(
			settings.containerInventoryVisibility,
			isSneaking,
		);

		let renderData: BlockRenderDataInterface;
		try {
			renderData = BlockHandler.createRenderData(block, player, {
				includeInventory,
			});
		} catch (error) {
			this.log.warn(`Failed to build block render data for ${block.typeId}: ${error}`);
			return undefined;
		}

		if (!includeInventory) {
			renderData.inventory = undefined;
			renderData.inventoryOverflow = 0;
		}

		const showTools = shouldDisplayFeature(
			settings.effectiveToolVisibility,
			isSneaking,
		);
		if (!showTools) {
			renderData.toolIcons = EMPTY_BLOCK_TOOL_ICONS;
		}

		const blockTypeId = block.typeId;
		const hitNamespace = this.resolveNamespace(lookAtObject.hitIdentifier);

		const aliasKey = (nameAliases as Record<string, string>)[blockTypeId.replace(/.*:/g, "")];
		const displayName = aliasKey ? `${aliasKey}.name` : block.localizationKey;

		const showBlockStates = shouldDisplayFeature(
			settings.blockStatesVisibility,
			isSneaking,
		);
		const extendedInfoActive = Boolean(renderData.blockStates && showBlockStates);

		const frameItemTranslationKey = this.resolveFrameItemKey(blockTypeId, lookAtObject.hitIdentifier);
		const inventorySignature = includeInventory ? this.encodeInventory(renderData.inventory) : "";

		return {
			type: LookAtObjectType.TILE,
			hitIdentifier: lookAtObject.hitIdentifier,
			namespace: hitNamespace,
			displayName,
			block,
			blockTypeId,
			renderData,
			inventorySignature,
			extendedInfoActive,
			blockIconAlias: this.resolveBlockIconAlias(blockTypeId, block),
			itemInsideFrameTranslationKey: frameItemTranslationKey,
		};
	}

	private finalizeEntity(context: EntityLookContext): LookResolution {
		const metadata: LookAtObjectMetadata = {
			type: LookAtObjectType.ENTITY,
			hitIdentifier: context.entity.typeId,
			namespace: context.namespace,
			displayName: context.displayName,
			renderData: context.renderData,
			...(context.nameTagContextTranslationKey && {
				nameTagContextTranslationKey: context.nameTagContextTranslationKey,
			}),
			...(context.itemContextIdentifier && {
				itemContextIdentifier: context.itemContextIdentifier,
			}),
		};

		const iconRequests: IconSlotRequest[] = [];
		let entityIcon = context.itemStack;
		if (context.entityIconAlias) {
			try {
				entityIcon = new ItemStack(context.entityIconAlias);
			} catch (error) {
				this.log.warn(
					`Failed to resolve entity icon alias ${context.entityIconAlias}: ${error}`,
				);
			}
		}
		if (entityIcon) {
			iconRequests.push(InventoryMirror.createPrimaryIconRequest(entityIcon));
		}

		return {
			metadata,
			iconRequests,
			extendedInfoActive: false,
		};
	}

	private finalizeBlock(context: BlockLookContext): LookResolution {
		const metadata: LookAtObjectMetadata = {
			type: LookAtObjectType.TILE,
			hitIdentifier: context.blockTypeId,
			namespace: context.namespace,
			displayName: context.displayName,
			renderData: context.renderData,
			...(context.itemInsideFrameTranslationKey && {
				itemInsideFrameTranslationKey: context.itemInsideFrameTranslationKey,
			}),
		};

		let primaryIconRequest = InventoryMirror.createPrimaryIconRequest(context.block);
		if (context.blockIconAlias) {
			try {
				primaryIconRequest = InventoryMirror.createPrimaryIconRequest(
					new ItemStack(context.blockIconAlias),
				);
			} catch (error) {
				this.log.warn(`Failed to resolve icon alias ${context.blockIconAlias}: ${error}`);
			}
		}

		const iconRequests: IconSlotRequest[] = [primaryIconRequest];

		if (context.renderData.inventory) {
			iconRequests.push(
				...InventoryMirror.createInventoryRequests(context.renderData.inventory),
			);
		}

		return {
			metadata,
			iconRequests,
			extendedInfoActive: context.extendedInfoActive,
		};
	}

	private resolveBlockIconAlias(
		blockTypeId: string,
		block: LookAtBlockInterface["block"],
	): string | undefined {
		const aliases = iconAliases as Record<string, BlockIconAliasDefinition>;
		const aliasKey = blockTypeId.replace(/.*:/g, "");
		if (!Object.prototype.hasOwnProperty.call(aliases, aliasKey)) return undefined;

		const definition = aliases[aliasKey];
		if (typeof definition === "string") return definition;

		const fallback = definition.default;
		if (!definition.state) return fallback;

		let states: Record<string, boolean | number | string>;
		try {
			states = block.permutation.getAllStates();
		} catch (error) {
			this.log.warn(`Failed to read block states for ${blockTypeId}: ${error}`);
			return fallback;
		}

		const shortStateName = definition.state.replace(/.*:/g, "");
		const stateName = Object.prototype.hasOwnProperty.call(states, definition.state)
			? definition.state
			: shortStateName;
		const stateValue = states[stateName];
		if (stateValue === undefined || !definition.values) return fallback;

		const stateKey = String(stateValue);
		if (!Object.prototype.hasOwnProperty.call(definition.values, stateKey)) {
			return fallback;
		}
		return definition.values[stateKey];
	}

	private resolveEntityIconAlias(entity: LookAtEntityInterface["entity"]): string | undefined {
		const aliases = entityIconAliases as Record<string, EntityIconAliasDefinition>;
		const aliasKey = Object.prototype.hasOwnProperty.call(aliases, entity.typeId)
			? entity.typeId
			: entity.typeId.replace(/.*:/g, "");
		if (!Object.prototype.hasOwnProperty.call(aliases, aliasKey)) return undefined;

		const definition = aliases[aliasKey];
		if (typeof definition === "string") return definition;

		const fallback = definition.default;
		if (!definition.property && !definition.component) return fallback;

		let stateValue: boolean | number | string | undefined;
		try {
			if (definition.component) {
				const component = entity.getComponent(definition.component);
				const componentValue =
					component && "value" in component ? component.value : undefined;
				if (
					typeof componentValue === "boolean" ||
					typeof componentValue === "number" ||
					typeof componentValue === "string"
				) {
					stateValue = componentValue;
				}
			} else if (definition.property) {
				stateValue = entity.getProperty(definition.property);
			}
		} catch (error) {
			this.log.warn(
				`Failed to read entity icon state for ${entity.typeId}: ${error}`,
			);
			return fallback;
		}

		if (stateValue === undefined || !definition.values) return fallback;
		const stateKey = String(stateValue);
		if (!Object.prototype.hasOwnProperty.call(definition.values, stateKey)) {
			return fallback;
		}
		return definition.values[stateKey];
	}

	private resolveNamespace(hitIdentifier: string): string {
		return hitIdentifier.includes(":")
			? hitIdentifier.substring(0, hitIdentifier.indexOf(":") + 1)
			: "minecraft:";
	}

	private resolveFrameItemKey(blockTypeId: string, hitIdentifier: string): string | undefined {
		if (!frameBlockIds.includes(blockTypeId)) return undefined;
		if (frameBlockIds.includes(hitIdentifier)) return undefined;

		const namespaceLess = hitIdentifier.replace(/.*:/g, "");
		const mappedAlias = (nameAliases as Record<string, string>)[namespaceLess];
		if (mappedAlias) {
			return `${mappedAlias}.name`;
		}

		try {
			return new ItemStack(hitIdentifier).localizationKey;
		} catch {
			return undefined;
		}
	}

	private encodeInventory(inventory: BlockRenderDataInterface["inventory"]): string {
		if (!inventory || inventory.length === 0) return "";
		return inventory
			.map((entry) => {
				const typeId = entry.item?.typeId ?? "minecraft:air";
				const amount = entry.item?.amount ?? 0;
				return `${entry.slot}:${typeId}:${amount}`;
			})
			.join("|");
	}
}



//#region Types
interface BaseLookContext {
	type: LookAtObjectType;
	hitIdentifier: string;
	namespace: string;
	displayName: string;
}

interface BlockLookContext extends BaseLookContext {
	type: LookAtObjectType.TILE;
	block: LookAtBlockInterface["block"];
	blockTypeId: string;
	renderData: BlockRenderDataInterface;
	inventorySignature: string;
	extendedInfoActive: boolean;
	blockIconAlias?: string;
	itemInsideFrameTranslationKey?: string;
}

interface EntityLookContext extends BaseLookContext {
	type: LookAtObjectType.ENTITY;
	entity: LookAtEntityInterface["entity"];
	renderData: EntityRenderDataInterface;
	nameTagContextTranslationKey?: string;
	itemContextIdentifier?: string;
	itemStack?: ItemStack;
	entityIconAlias?: string;
	isPlayer: boolean;
}

type LookContext = BlockLookContext | EntityLookContext;

type EntityIconAliasDefinition =
	| string
	| {
			property?: string;
			component?: string;
			values?: Record<string, string>;
			default?: string;
	  };

type BlockIconAliasDefinition =
	| string
	| {
			state?: string;
			values?: Record<string, string>;
			default?: string;
	  };

export interface LookAssessment {
	hasTarget: boolean;
	signature?: string;
	context?: LookContext;
}

export interface LookResolution {
	metadata: LookAtObjectMetadata;
	iconRequests: IconSlotRequest[];
	extendedInfoActive: boolean;
}
