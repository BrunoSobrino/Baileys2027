/**
 * src/Utils/link-preview-metadata.ts
 *
 * Port de Elaina (src/Utils/link-preview-metadata.js, MIT).
 * Previews sociales ricas: construye y lee `linkPreviewMetadata` (tipo de
 * post, video inline, música, tarjetas finales) en mensajes de texto.
 * Constructores/parsers puros, sin I/O. No confundir con el `link-preview.ts`
 * del oficial (getUrlInfo), que sigue aparte.
 *
 * Nota de proto: los campos usados (socialMediaPostType, linkInlineVideoMuted,
 * videoContentUrl, musicMetadata, fbExperimentId, endCardTiles) ya existen en
 * el WAProto de Baileys2027.
 */

import { proto } from '../../WAProto/index.js'

export const SocialMediaPostType = Object.freeze({
	NONE: 0,
	REEL: 1,
	LIVE_VIDEO: 2,
	LONG_VIDEO: 3,
	SINGLE_IMAGE: 4,
	CAROUSEL: 5
})

export type SocialMediaPostTypeValue = (typeof SocialMediaPostType)[keyof typeof SocialMediaPostType]

export type SocialPreviewInput = {
	postType?: SocialMediaPostTypeValue
	videoUrl?: string
	videoCaption?: string
	muted?: boolean
	durationSeconds?: number
	experimentId?: number
	music?: proto.IEmbeddedMusic
	endCards?: proto.Message.IVideoEndCard[]
}

export type SocialPreview = {
	postType?: SocialMediaPostTypeValue
	durationSeconds?: number
	muted?: boolean
	videoUrl?: string
	videoCaption?: string
	music?: proto.IEmbeddedMusic
	experimentId?: number
	endCards?: proto.Message.IVideoEndCard[]
}

const drop = <T extends Record<string, unknown>>(object: T): T => {
	for (const key of Object.keys(object)) {
		if (object[key] === undefined || object[key] === null) {
			delete object[key]
		}
	}

	return object
}

export const videoEndCard = ({
	username,
	caption,
	thumbnailUrl,
	profilePictureUrl
}: {
	username?: string
	caption?: string
	thumbnailUrl?: string
	profilePictureUrl?: string
} = {}) =>
	drop({
		username,
		caption,
		thumbnailImageUrl: thumbnailUrl,
		profilePictureUrl
	})

/**
 * The same video url and music node exist twice, once nested in
 * LinkPreviewMetadata and once directly on ExtendedTextMessage. Which one the
 * client reads is not visible from the client, so both carry the same value.
 */
export const buildSocialPreview = ({
	postType,
	videoUrl,
	videoCaption,
	muted,
	durationSeconds,
	experimentId,
	music,
	endCards
}: SocialPreviewInput = {}) => {
	if (postType !== undefined && !(Object.values(SocialMediaPostType) as number[]).includes(postType)) {
		throw new TypeError(`postType ${postType} is not one of ${Object.keys(SocialMediaPostType).join(', ')}`)
	}

	if (durationSeconds !== undefined && (!Number.isFinite(Number(durationSeconds)) || Number(durationSeconds) < 0)) {
		throw new TypeError('durationSeconds must be a non-negative number of seconds, not milliseconds')
	}

	const metadata = drop({
		socialMediaPostType: postType,
		linkMediaDuration: durationSeconds === undefined ? undefined : Math.round(Number(durationSeconds)),
		linkInlineVideoMuted: muted === undefined ? undefined : !!muted,
		videoContentUrl: videoUrl,
		videoContentCaption: videoCaption,
		musicMetadata: music,
		fbExperimentId: experimentId
	})

	return drop({
		linkPreviewMetadata: Object.keys(metadata).length ? metadata : undefined,
		videoContentUrl: videoUrl,
		musicMetadata: music,
		endCardTiles: endCards?.length ? endCards : undefined
	})
}

export const readSocialPreview = (
	msg: { message?: proto.IMessage } | proto.IMessage | undefined | null
): SocialPreview | null => {
	const message = (msg as { message?: proto.IMessage } | undefined)?.message ?? (msg as proto.IMessage | undefined)
	const text = message?.extendedTextMessage
	if (!text) {
		return null
	}

	const metadata = text.linkPreviewMetadata
	if (!metadata && !text.endCardTiles?.length && !text.videoContentUrl) {
		return null
	}

	return drop({
		postType: metadata?.socialMediaPostType as SocialMediaPostTypeValue | undefined,
		durationSeconds: metadata?.linkMediaDuration,
		muted: metadata?.linkInlineVideoMuted,
		videoUrl: metadata?.videoContentUrl ?? text.videoContentUrl,
		videoCaption: metadata?.videoContentCaption,
		music: metadata?.musicMetadata ?? text.musicMetadata,
		experimentId: metadata?.fbExperimentId,
		endCards: text.endCardTiles?.length ? text.endCardTiles : undefined
	}) as SocialPreview
}
