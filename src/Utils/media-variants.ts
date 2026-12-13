/**
 * src/Utils/media-variants.ts
 *
 * Agrupa las variantes de un mismo medio (HD, HEVC, motion photo) que
 * WhatsApp sube como mensajes asociados al original, y elige la mejor.
 * Port adaptado de Elaina 1.5.0 (src/messages/media-variants.js, MIT).
 */

import { proto } from '../../WAProto/index.js'
import type { WAMessage } from '../Types'
import { normalizeMessageContent } from './messages'

export type MediaVariantQuality = 'original' | 'hd' | 'hevc' | 'motion' | 'sd'

export type MediaVariant = {
	message: WAMessage
	quality: MediaVariantQuality
	kind: 'image' | 'video'
	associationType?: proto.MessageAssociation.AssociationType | null
}

export type MediaVariantGroup = {
	parent?: WAMessage
	variants: MediaVariant[]
	best: MediaVariant | null
}

const VARIANT_ASSOCIATIONS = new Set<proto.MessageAssociation.AssociationType>([
	proto.MessageAssociation.AssociationType.HD_IMAGE_DUAL_UPLOAD,
	proto.MessageAssociation.AssociationType.HD_VIDEO_DUAL_UPLOAD,
	proto.MessageAssociation.AssociationType.HEVC_VIDEO_DUAL_UPLOAD,
	proto.MessageAssociation.AssociationType.MOTION_PHOTO
])

const QUALITY_RANK: Record<MediaVariantQuality, number> = {
	original: 5,
	hd: 4,
	hevc: 3,
	motion: 2,
	sd: 1
}

const contentOf = (message: WAMessage | null | undefined) => normalizeMessageContent(message?.message)

const mediaOf = (
	message: WAMessage
): { kind: 'image' | 'video'; media: proto.Message.IImageMessage | proto.Message.IVideoMessage } | null => {
	const content = contentOf(message)
	if (!content) {
		return null
	}

	if (content.imageMessage) {
		return { kind: 'image', media: content.imageMessage }
	}

	if (content.videoMessage) {
		return { kind: 'video', media: content.videoMessage }
	}

	return null
}

const associationOf = (message: WAMessage) => contentOf(message)?.messageContextInfo?.messageAssociation

const groupIdOf = (key: proto.IMessageKey | null | undefined): string | undefined => {
	if (!key?.id) {
		return undefined
	}

	return `${key.remoteJid ?? ''}|${key.id}`
}

const qualityOf = (
	message: WAMessage,
	association: proto.IMessageAssociation | null | undefined
): MediaVariantQuality => {
	const media = mediaOf(message)
	const paired = media?.media.contextInfo?.pairedMediaType
	switch (paired) {
		case proto.ContextInfo.PairedMediaType.SD_VIDEO_PARENT:
		case proto.ContextInfo.PairedMediaType.SD_IMAGE_PARENT:
			return 'sd'
		case proto.ContextInfo.PairedMediaType.HD_VIDEO_CHILD:
		case proto.ContextInfo.PairedMediaType.HD_IMAGE_CHILD:
			return 'hd'
		case proto.ContextInfo.PairedMediaType.HEVC_VIDEO_PARENT:
		case proto.ContextInfo.PairedMediaType.HEVC_VIDEO_CHILD:
			return 'hevc'
		case proto.ContextInfo.PairedMediaType.MOTION_PHOTO_PARENT:
		case proto.ContextInfo.PairedMediaType.MOTION_PHOTO_CHILD:
			return 'motion'
		default:
			break
	}

	switch (association?.associationType) {
		case proto.MessageAssociation.AssociationType.HD_IMAGE_DUAL_UPLOAD:
		case proto.MessageAssociation.AssociationType.HD_VIDEO_DUAL_UPLOAD:
			return 'hd'
		case proto.MessageAssociation.AssociationType.HEVC_VIDEO_DUAL_UPLOAD:
			return 'hevc'
		case proto.MessageAssociation.AssociationType.MOTION_PHOTO:
			return 'motion'
		default:
			return 'sd'
	}
}

export type MediaVariantInput =
	| Iterable<WAMessage>
	| Map<unknown, WAMessage>
	| Record<string, WAMessage>
	| null
	| undefined

const asList = (messages: MediaVariantInput): WAMessage[] => {
	if (!messages) {
		return []
	}

	if (Array.isArray(messages)) {
		return messages
	}

	if (messages instanceof Map) {
		return [...messages.values()]
	}

	if (typeof (messages as Iterable<WAMessage>)[Symbol.iterator] === 'function') {
		return [...(messages as Iterable<WAMessage>)]
	}

	return Object.values(messages as Record<string, WAMessage>)
}

const bestOf = (variants: MediaVariant[]): MediaVariant | null =>
	variants.reduce<MediaVariant | null>((best, variant) => {
		if (!best) {
			return variant
		}

		return QUALITY_RANK[variant.quality] > QUALITY_RANK[best.quality] ? variant : best
	}, null)

/**
 * Agrupa mensajes que son variantes del mismo medio. Solo devuelve grupos
 * con más de una variante, o cuyo padre no está en la lista (hijos sueltos).
 */
export const getMediaVariants = (messages: MediaVariantInput): MediaVariantGroup[] => {
	const groups = new Map<string, { parent?: WAMessage; variants: MediaVariant[] }>()
	for (const message of asList(messages)) {
		const media = mediaOf(message)
		if (!media) {
			continue
		}

		const association = associationOf(message)
		const associationType = association?.associationType
		const child = !!(
			association?.parentMessageKey &&
			associationType !== undefined &&
			associationType !== null &&
			VARIANT_ASSOCIATIONS.has(associationType)
		)
		const id = child ? groupIdOf(association?.parentMessageKey) : groupIdOf(message.key)
		if (!id) {
			continue
		}

		const group = groups.get(id) ?? { parent: undefined, variants: [] }
		const variant: MediaVariant = {
			message,
			quality: qualityOf(message, association),
			kind: media.kind,
			associationType: association?.associationType
		}
		if (child) {
			group.variants.push(variant)
		} else {
			group.parent = message
			group.variants.unshift(variant)
		}

		groups.set(id, group)
	}

	return [...groups.values()]
		.filter(group => group.variants.length > 1 || !group.parent)
		.map(group => ({ ...group, best: bestOf(group.variants) }))
}

/** la variante pedida (o la mejor) del grupo al que pertenece `message` */
export const getMediaVariant = (
	message: WAMessage,
	messages: MediaVariantInput,
	{ quality = 'best' }: { quality?: MediaVariantQuality | 'best' } = {}
): WAMessage => {
	const id = groupIdOf(message?.key)
	if (!id) {
		return message
	}

	const group = getMediaVariants(messages).find(entry => {
		if (groupIdOf(entry.parent?.key) === id) {
			return true
		}

		return entry.variants.some(variant => groupIdOf(variant.message.key) === id)
	})
	if (!group) {
		return message
	}

	if (quality === 'best') {
		return group.best?.message ?? message
	}

	const variant = group.variants.find(entry => entry.quality === quality)
	return variant?.message ?? group.best?.message ?? message
}
