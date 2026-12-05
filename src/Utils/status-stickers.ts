/**
 * src/Utils/status-stickers.ts
 *
 * Port de Elaina (src/Utils/status-stickers.js, MIT).
 * Stickers para estados: ubicación, canal, enlace, música
 * (`buildMusicMessage`/`readMusicMessage`), mensaje citado y
 * sticker-sobre-sticker, con área normalizada (fracción del medio).
 *
 * Se conserva la restricción de seguridad de Elaina: `MUSIC_ALLOWED_HOSTS`
 * limita `songUri`/`artworkUri` a dominios Meta; el cliente no dibuja nada
 * con otros hosts. Ambas URIs vienen de entradas del catálogo de música de
 * Meta: hay que copiarlas de un mensaje recibido, no apuntar a un archivo propio.
 *
 * Nota de proto: `buildMusicMessage` y los builders de stickers devuelven
 * objetos planos (sin proto.create) y `normalizeStickers` usa
 * `proto.InteractiveAnnotation` (presente en Baileys2027), así que el archivo
 * compila tal cual. En el cable, `musicMessage` necesita el campo en el
 * WAProto (Elaina lo tiene; Baileys2027 NO, a 2026-12-05).
 */

import { proto } from '../../WAProto/index.js'

export const StatusLinkType = Object.freeze({
	RASTERIZED_LINK_PREVIEW: 1,
	RASTERIZED_LINK_TRUNCATED: 2,
	RASTERIZED_LINK_FULL_URL: 3
})

export const STICKER_DEFAULT_AREA = Object.freeze({ x: 0.25, y: 0.4, width: 0.5, height: 0.2 })

export type StickerAreaInput = {
	x?: number
	y?: number
	width?: number
	height?: number
}

export type StickerAreaPoint = { x: number; y: number }

const trimUndefined = <T extends Record<string, unknown>>(object: T): T => {
	for (const key of Object.keys(object)) {
		if (object[key] === undefined) {
			delete object[key]
		}
	}

	return object
}

const fraction = (value: unknown, name: string): number => {
	const number = Number(value)
	if (!Number.isFinite(number) || number < 0 || number > 1) {
		throw new TypeError(`${name} must be between 0 and 1, the client reads these as a fraction of the media`)
	}

	return number
}

export const stickerArea = ({ x, y, width, height }: StickerAreaInput = STICKER_DEFAULT_AREA): StickerAreaPoint[] => {
	const left = fraction(x, 'x')
	const top = fraction(y, 'y')
	const right = fraction(left + Number(width), 'x + width')
	const bottom = fraction(top + Number(height), 'y + height')
	if (right <= left || bottom <= top) {
		throw new TypeError('a sticker area needs a positive width and height')
	}

	return [
		{ x: left, y: top },
		{ x: right, y: top },
		{ x: right, y: bottom },
		{ x: left, y: bottom }
	]
}

const annotation = (area: StickerAreaInput | StickerAreaPoint[] | undefined, fields: Record<string, unknown>) => ({
	polygonVertices: Array.isArray(area) ? area : stickerArea(area),
	...fields
})

export const locationSticker = ({
	latitude,
	longitude,
	name,
	area,
	skipConfirmation
}: {
	latitude?: number | string
	longitude?: number | string
	name?: string
	area?: StickerAreaInput | StickerAreaPoint[]
	skipConfirmation?: boolean
} = {}) => {
	const degreesLatitude = Number(latitude)
	const degreesLongitude = Number(longitude)
	if (!Number.isFinite(degreesLatitude) || !Number.isFinite(degreesLongitude)) {
		throw new TypeError('locationSticker needs a numeric latitude and longitude')
	}

	return annotation(area, {
		location: { degreesLatitude, degreesLongitude, ...(name ? { name } : {}) },
		...(skipConfirmation === undefined ? {} : { shouldSkipConfirmation: !!skipConfirmation })
	})
}

export const channelSticker = ({
	jid,
	name,
	serverMessageId = 0,
	accessibilityText,
	area
}: {
	jid?: string
	name?: string
	serverMessageId?: number | string
	accessibilityText?: string
	area?: StickerAreaInput | StickerAreaPoint[]
} = {}) => {
	if (typeof jid !== 'string' || !jid.endsWith('@newsletter')) {
		throw new TypeError('channelSticker needs the channel jid, the one ending in @newsletter')
	}

	return annotation(area, {
		newsletter: {
			newsletterJid: jid,
			serverMessageId: Number(serverMessageId),
			...(name ? { newsletterName: name } : {}),
			...(accessibilityText ? { accessibilityText } : {})
		}
	})
}

export const linkSticker = ({
	url,
	title,
	area,
	linkType = StatusLinkType.RASTERIZED_LINK_PREVIEW
}: {
	url?: string
	title?: string
	area?: StickerAreaInput | StickerAreaPoint[]
	linkType?: number
} = {}) => {
	if (typeof url !== 'string' || !url) {
		throw new TypeError('linkSticker needs a url')
	}

	return annotation(area, {
		tapAction: { tapUrl: url, ...(title ? { title } : {}) },
		statusLinkType: linkType
	})
}

export type MusicStickerInput = {
	songId?: string
	title?: string
	author?: string
	mediaId?: string
	artworkDirectPath?: string
	artworkSha256?: string | Buffer | Uint8Array
	artworkEncSha256?: string | Buffer | Uint8Array
	artworkMediaKey?: string | Buffer | Uint8Array
	artistAttribution?: string
	countryBlocklist?: string | Buffer | Uint8Array
	isExplicit?: boolean
	startTimeMs?: number
	derivedStartTimeMs?: number
	durationMs?: number
	area?: StickerAreaInput | StickerAreaPoint[]
}

export const musicSticker = ({
	songId,
	title,
	author,
	mediaId,
	artworkDirectPath,
	artworkSha256,
	artworkEncSha256,
	artworkMediaKey,
	artistAttribution,
	countryBlocklist,
	isExplicit,
	startTimeMs = 0,
	derivedStartTimeMs,
	durationMs,
	area
}: MusicStickerInput = {}) => {
	if (!songId && !mediaId) {
		throw new TypeError('musicSticker needs at least a songId or a musicContentMediaId')
	}

	const bytes = (value: string | Buffer | Uint8Array | undefined) =>
		value === undefined ? undefined : Buffer.isBuffer(value) ? value : Buffer.from(value as string, 'base64')
	const embeddedMusic: Record<string, unknown> = {
		...(songId ? { songId: String(songId) } : {}),
		...(mediaId ? { musicContentMediaId: String(mediaId) } : {}),
		...(title ? { title } : {}),
		...(author ? { author } : {}),
		...(artistAttribution ? { artistAttribution } : {}),
		...(artworkDirectPath ? { artworkDirectPath } : {}),
		...(isExplicit === undefined ? {} : { isExplicit: !!isExplicit }),
		musicSongStartTimeInMs: Number(startTimeMs),
		...(derivedStartTimeMs === undefined ? {} : { derivedContentStartTimeInMs: Number(derivedStartTimeMs) }),
		...(durationMs === undefined ? {} : { overlapDurationInMs: Number(durationMs) })
	}
	for (const [key, value] of [
		['artworkSha256', artworkSha256],
		['artworkEncSha256', artworkEncSha256],
		['artworkMediaKey', artworkMediaKey],
		['countryBlocklist', countryBlocklist]
	] as Array<[string, string | Buffer | Uint8Array | undefined]>) {
		const buffer = bytes(value)
		if (buffer) {
			embeddedMusic[key] = buffer
		}
	}

	return annotation(area, { embeddedContent: { embeddedMusic } })
}

export const messageSticker = ({
	stanzaId,
	message,
	area
}: {
	stanzaId?: string
	message?: unknown
	area?: StickerAreaInput | StickerAreaPoint[]
} = {}) => {
	if (!message) {
		throw new TypeError('messageSticker needs the message it embeds')
	}

	return annotation(area, {
		embeddedContent: { embeddedMessage: { ...(stanzaId ? { stanzaId } : {}), message } }
	})
}

export const stickerMessageSticker = ({
	sticker,
	area
}: {
	sticker?: Record<string, unknown>
	area?: StickerAreaInput | StickerAreaPoint[]
} = {}) => {
	if (!sticker || typeof sticker !== 'object' || Array.isArray(sticker)) {
		throw new TypeError('stickerMessageSticker needs a StickerMessage object')
	}

	return annotation(area, { sticker })
}

const ACTIONS = ['location', 'newsletter', 'embeddedAction', 'tapAction']

export const normalizeStickers = (stickers: Record<string, any> | Array<Record<string, any>> | undefined | null) => {
	const list = Array.isArray(stickers) ? stickers : [stickers]
	return list.filter(Boolean).map((sticker, index) => {
		const vertices = sticker.polygonVertices
		if (!Array.isArray(vertices) || vertices.length !== 4) {
			throw new TypeError(`sticker ${index} needs four polygonVertices, the client reads corner 0 and corner 2`)
		}

		const actions = ACTIONS.filter(name => sticker[name] !== undefined && sticker[name] !== null)
		if (actions.length > 1) {
			throw new TypeError(
				`sticker ${index} sets ${actions.join(' and ')}, but the client reads only one action per sticker`
			)
		}

		return proto.InteractiveAnnotation.fromObject(sticker)
	})
}

export type ReadSticker = {
	kind: 'location' | 'channel' | 'link' | 'music' | 'sticker' | 'message' | 'unknown'
	area?: { x: number; y: number; width: number; height: number }
	location?: unknown
	channel?: unknown
	link?: { url: string; title?: string; linkType?: number }
	music?: { songId?: string; title?: string; author?: string }
	sticker?: unknown
	message?: unknown
	annotation: proto.InteractiveAnnotation
}

export const readStickers = (message: Record<string, any> | undefined | null): ReadSticker[] => {
	const media = message?.imageMessage ?? message?.videoMessage ?? message
	const annotations = media?.interactiveAnnotations
	if (!Array.isArray(annotations) || !annotations.length) {
		return []
	}

	return annotations.map((item: Record<string, any>) => {
		const [topLeft, , bottomRight] = item.polygonVertices ?? []
		const music = item.embeddedContent?.embeddedMusic
		return {
			kind: item.location
				? 'location'
				: item.newsletter
					? 'channel'
					: item.tapAction
						? 'link'
						: music
							? 'music'
							: item.sticker
								? 'sticker'
								: item.embeddedContent?.embeddedMessage
									? 'message'
									: 'unknown',
			area:
				topLeft && bottomRight
					? { x: topLeft.x, y: topLeft.y, width: bottomRight.x - topLeft.x, height: bottomRight.y - topLeft.y }
					: undefined,
			location: item.location ?? undefined,
			channel: item.newsletter ?? undefined,
			link: item.tapAction
				? { url: item.tapAction.tapUrl, title: item.tapAction.title, linkType: item.statusLinkType }
				: undefined,
			music: music ? { songId: music.songId, title: music.title, author: music.author } : undefined,
			sticker: item.sticker ?? undefined,
			message: item.embeddedContent?.embeddedMessage ?? undefined,
			annotation: item
		} as ReadSticker
	})
}

export const MusicMessageStyle = Object.freeze({ UNKNOWN: 0, VINYL: 1 })

export const MUSIC_ALLOWED_HOSTS = Object.freeze([
	'.whatsapp.net',
	'.whatsapp.com',
	'.fbcdn.net',
	'.facebook.com',
	'.instagram.com',
	'.cdninstagram.com'
])

export const isMusicHostAllowed = (value: unknown): boolean => {
	let host: string | undefined
	try {
		host = new URL(String(value)).hostname.toLowerCase()
	} catch {
		return false
	}

	return MUSIC_ALLOWED_HOSTS.some(suffix => host!.endsWith(suffix) || host === suffix.slice(1))
}

const assertMusicHost = (value: string | undefined, label: string): string | undefined => {
	if (value === undefined) {
		return undefined
	}

	if (!isMusicHostAllowed(value)) {
		throw new TypeError(
			`${label} must be hosted on ${MUSIC_ALLOWED_HOSTS.join(', ')} — the client refuses any other host ` +
				'and draws nothing. Both uris come from Meta music catalog entries, so carry them over from a ' +
				'message you received rather than pointing at your own file'
		)
	}

	return value
}

const embeddedMusicOf = (options: MusicStickerInput) =>
	(musicSticker(options) as unknown as { embeddedContent: { embeddedMusic: Record<string, unknown> } }).embeddedContent
		.embeddedMusic

export const buildMusicMessage = ({
	songUri,
	artworkUri,
	style = MusicMessageStyle.VINYL,
	contextInfo,
	...music
}: MusicStickerInput & {
	songUri?: string
	artworkUri?: string
	style?: number
	contextInfo?: proto.IContextInfo
} = {}) =>
	trimUndefined({
		embeddedMusic: embeddedMusicOf(music),
		songUri: assertMusicHost(songUri, 'songUri'),
		artworkUri: assertMusicHost(artworkUri, 'artworkUri'),
		style,
		contextInfo
	})

export const readMusicMessage = (msg: { message?: Record<string, any> } | Record<string, any> | undefined | null) => {
	const message =
		(msg as { message?: Record<string, any> } | undefined)?.message ?? (msg as Record<string, any> | undefined)
	const music = message?.musicMessage
	if (!music) {
		return null
	}

	const embedded = music.embeddedMusic ?? {}
	return {
		songId: embedded.songId,
		mediaId: embedded.musicContentMediaId,
		title: embedded.title,
		author: embedded.author,
		artistAttribution: embedded.artistAttribution,
		isExplicit: embedded.isExplicit,
		startTimeMs: embedded.musicSongStartTimeInMs,
		durationMs: embedded.overlapDurationInMs,
		songUri: music.songUri,
		artworkUri: music.artworkUri,
		style: music.style,
		embeddedMusic: embedded
	}
}
