/**
 * src/Utils/group-metadata-cache.ts
 *
 * Port de Elaina (src/Utils/group-metadata-cache.js, MIT).
 * Validadores puros para metadatos de grupo cacheados: un registro solo sirve
 * si trae `participants` y un `addressingMode` conocido (pn/lid).
 * Sin I/O, sin dependencias.
 */

export const GROUP_ADDRESSING_MODES = Object.freeze(['pn', 'lid'] as const)

export type GroupAddressingMode = (typeof GROUP_ADDRESSING_MODES)[number]

export type CachedGroupMetadata = {
	participants?: unknown
	addressingMode?: unknown
	[key: string]: unknown
}

export const isUsableGroupMetadata = (metadata: unknown): metadata is CachedGroupMetadata => {
	if (!metadata || typeof metadata !== 'object') {
		return false
	}

	const { participants, addressingMode } = metadata as CachedGroupMetadata
	if (!Array.isArray(participants)) {
		return false
	}

	return (GROUP_ADDRESSING_MODES as readonly unknown[]).includes(addressingMode)
}

export const describeUnusableGroupMetadata = (metadata: unknown): string => {
	if (!metadata || typeof metadata !== 'object') {
		return 'nothing cached'
	}

	const { participants, addressingMode } = metadata as CachedGroupMetadata
	if (!Array.isArray(participants)) {
		return 'no participants'
	}

	if (addressingMode === undefined || addressingMode === null) {
		return 'no addressingMode'
	}

	return `addressingMode ${JSON.stringify(addressingMode)} is not pn or lid`
}
