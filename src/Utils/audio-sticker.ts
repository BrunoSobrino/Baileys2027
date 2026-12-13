/**
 * src/Utils/audio-sticker.ts
 *
 * Port de Elaina (src/Utils/audio-sticker.js, MIT).
 * `prepareAudioStickerMessage` combina un sticker (imagen/video a WebP animado
 * 512x512) con un audio (a Opus/ogg) en un solo `audioStickerMessage`.
 * ffmpeg/sharp con argumentos fijos, sin shell con input del usuario.
 *
 * Comparación con la implementación del bot (PR #450, `sound-sticker.js`):
 * - Elaina aporta el pipeline de conversión completo: video→WebP animado,
 *   imagen→WebP (con detección de animado), audio→Opus/ogg, y detección de
 *   Ogg/Opus y MP4 ya válidos sin reconvertir. El bot no tenía esa conversión.
 * - El WAProto actual ya trae `Message.audioStickerMessage`,
 *   `StickerMessage.audioMessage`/`emojis` y `MediaDomainInfo`, así que el
 *   payload completo (wrapper, emoji, `mediaDomainInfo` E2EE en sticker y
 *   audio, `messageSecret`) va tal cual en el cable.
 * - Reuse: un sticker/audio ya subido (con `mediaKey` y url/directPath, p.
 *   ej. el de un mensaje citado) se reusa sin re-descargar ni re-subir; solo
 *   imagen/video citados se descargan, porque hay que transcodificarlos.
 *
 * Adaptaciones a Baileys2027:
 * - `loadFfmpeg` vivía en el `optional-media.js` de Elaina, que NO se porta
 *   (tarea: Baileys2027 ya tiene equivalente en messages-media.ts). Aquí va
 *   inline: import dinámico de `fluent-ffmpeg` (peer opcional, sin
 *   dependencia nueva obligatoria) con error claro si falta.
 * - `getImageProcessingLibrary` de Baileys2027 devuelve `{ sharp }` o
 *   `{ jimp }` (no `@napi-rs/image`): la rama sharp es la de Elaina; sin
 *   sharp no hay WebP (jimp no codifica WebP) y se lanza Boom 400.
 */

import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough } from 'stream'
import { proto } from '../../WAProto/index.js'
import type { MessageContentGenerationOptions, WAMediaUpload } from '../Types'
import { isAnimatedWebp } from './media-metadata.js'
import { normalizeMessageContent, prepareWAMessageMedia } from './messages.js'
import { downloadContentFromMessage, getImageProcessingLibrary, getStream, toBuffer } from './messages-media.js'

/** Carga perezosa de `fluent-ffmpeg` (peer opcional): solo se importa si se usa. */
const loadFfmpeg = async (): Promise<any> => {
	try {
		const specifier = 'fluent-ffmpeg'
		const mod = await import(specifier)
		return mod.default ?? mod
	} catch {
		throw new Boom('audio sticker conversion needs fluent-ffmpeg installed (optional peer dependency)', {
			statusCode: 400
		})
	}
}

const AUDIO_MIMETYPES = new Set(['audio/ogg; codecs=opus', 'audio/mp4', 'audio/m4a', 'audio/x-m4a'])
const STICKER_MIMETYPES = new Set(['image/webp', 'application/was'])

const mediaInput = (value: WAMediaUpload | string | URL): WAMediaUpload =>
	typeof value === 'string' || value instanceof URL ? { url: value } : value

const isWebp = (buffer: Buffer): boolean =>
	buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP'

const runFfmpegFile = async (inputPath: string, outputOptions: string[], errorMessage: string): Promise<Buffer> => {
	const ffmpeg = await loadFfmpeg()
	const output = new PassThrough()
	const chunks: Buffer[] = []
	output.on('data', chunk => chunks.push(chunk as Buffer))
	await new Promise<void>((resolve, reject) => {
		output.on('end', resolve)
		output.on('error', reject)
		ffmpeg(inputPath).outputOptions(outputOptions).on('error', reject).pipe(output, { end: true })
	})
	const buffer = Buffer.concat(chunks)
	if (!buffer.length) {
		throw new Boom(errorMessage, { statusCode: 400 })
	}

	return buffer
}

const withTempInput = async <T>(source: Buffer, fn: (inputPath: string) => Promise<T>): Promise<T> => {
	// Entrada por archivo temporal y no por pipe: el pipe no es buscable
	// y un MP4 con el moov al final puede no demuxarse.
	const directory = await mkdtemp(join(tmpdir(), 'baileys-audio-sticker-'))
	try {
		const inputPath = join(directory, 'input')
		await writeFile(inputPath, source)
		return await fn(inputPath)
	} finally {
		await rm(directory, { recursive: true, force: true }).catch(() => undefined)
	}
}

const runFfmpeg = async (
	media: WAMediaUpload | Buffer,
	options: MessageContentGenerationOptions,
	outputOptions: string[],
	errorMessage: string
): Promise<Buffer> => {
	const { stream } = await getStream(mediaInput(media), options.options)
	const source = await toBuffer(stream)
	if (!source.length) {
		throw new Boom(errorMessage, { statusCode: 400 })
	}

	return withTempInput(source, inputPath => runFfmpegFile(inputPath, outputOptions, errorMessage))
}

/**
 * Límites del sticker animado de WhatsApp: máximo 10 s y 500 KB. Sin
 * recorte ni tope de tamaño, un video largo genera un WebP de varios MB
 * que el cliente muestra estático (solo el primer frame), aunque el
 * payload declare `isAnimated` (verificado en vivo 2026-12-13 con un
 * video de 62 s). Por eso se codifica con perfiles descendentes de
 * fps/calidad/tamaño hasta caber, igual que el encoder del bot.
 */
export const ANIMATED_STICKER_MAX_SECONDS = 10
export const ANIMATED_STICKER_MAX_BYTES = 500_000

export type VideoToWebpProfile = { fps: number; quality: number; size: number }

export const videoToWebpProfiles: VideoToWebpProfile[] = [
	{ fps: 15, quality: 30, size: 512 },
	{ fps: 12, quality: 24, size: 512 },
	{ fps: 10, quality: 18, size: 512 },
	{ fps: 8, quality: 14, size: 512 },
	{ fps: 8, quality: 20, size: 384 },
	{ fps: 6, quality: 24, size: 320 },
	{ fps: 5, quality: 24, size: 256 }
]

export const buildVideoToWebpOptions = ({ fps, quality, size }: VideoToWebpProfile): string[] => [
	'-t',
	String(ANIMATED_STICKER_MAX_SECONDS),
	'-vf',
	`format=rgba,fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=decrease,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
	'-c:v',
	'libwebp_anim',
	'-lossless',
	'0',
	'-q:v',
	String(quality),
	'-loop',
	'0',
	'-an',
	'-f',
	'webp'
]

const videoToWebp = async (
	video: WAMediaUpload,
	options: MessageContentGenerationOptions
): Promise<{ buffer: Buffer; size: number }> => {
	// Se buferiza y se escribe a un temporal: la entrada por pipe no es
	// buscable (un MP4 con el moov al final puede no demuxarse) y cada
	// perfil necesita reintentar sobre la misma fuente.
	const { stream } = await getStream(mediaInput(video), options.options)
	const source = await toBuffer(stream)
	if (!source.length) {
		throw new Boom('audio sticker video is empty', { statusCode: 400 })
	}

	return withTempInput(source, async inputPath => {
		for (const profile of videoToWebpProfiles) {
			const webp = await runFfmpegFile(
				inputPath,
				buildVideoToWebpOptions(profile),
				'ffmpeg produced an empty animated sticker'
			)
			if (webp.length <= ANIMATED_STICKER_MAX_BYTES - 2000) {
				return { buffer: webp, size: profile.size }
			}
		}

		throw new Boom(
			`animated sticker exceeds the ${ANIMATED_STICKER_MAX_BYTES} byte WhatsApp limit even at the lowest profile`,
			{ statusCode: 400 }
		)
	})
}

const imageToWebp = async (
	image: WAMediaUpload,
	options: MessageContentGenerationOptions
): Promise<{ buffer: Buffer; isAnimated: boolean; isVideo: boolean; size?: number }> => {
	const { stream } = await getStream(mediaInput(image), options.options)
	const source = await toBuffer(stream)
	if (isWebp(source)) {
		return { buffer: source, isAnimated: isAnimatedWebp(source), isVideo: false }
	}

	if (source.length >= 12 && source.toString('ascii', 4, 8) === 'ftyp') {
		const visual = await videoToWebp(source, options)
		return { buffer: visual.buffer, isAnimated: true, isVideo: true, size: visual.size }
	}

	const lib = await getImageProcessingLibrary()
	let buffer: Buffer
	if ((lib as { sharp?: { default?: unknown } }).sharp?.default) {
		const sharp = (lib as { sharp: { default: (input: Buffer, opts?: unknown) => any } }).sharp.default
		buffer = await sharp(source, { animated: true })
			.resize(512, 512, { fit: 'inside' })
			.webp({ quality: 80 })
			.toBuffer()
	} else {
		throw new Boom('image conversion needs sharp', { statusCode: 400 })
	}

	buffer = Buffer.from(buffer)
	return { buffer, isAnimated: isAnimatedWebp(buffer), isVideo: false }
}

const prepareAudio = async (
	audio: WAMediaUpload,
	audioOptions: Record<string, any>,
	options: MessageContentGenerationOptions
): Promise<{ media: Buffer; audioOptions: Record<string, any> }> => {
	const { stream } = await getStream(mediaInput(audio), options.options)
	const source = await toBuffer(stream)
	if (!source.length) {
		throw new Boom('audio sticker audio is empty', { statusCode: 400 })
	}

	if (source.toString('ascii', 0, 4) === 'OggS' && source.includes(Buffer.from('OpusHead'))) {
		audioOptions.mimetype = 'audio/ogg; codecs=opus'
		return { media: source, audioOptions }
	}

	if (
		source.length >= 12 &&
		source.toString('ascii', 4, 8) === 'ftyp' &&
		AUDIO_MIMETYPES.has(audioOptions.mimetype?.toLowerCase()) &&
		audioOptions.mimetype !== 'audio/ogg; codecs=opus'
	) {
		// Solo pasa tal cual si el llamador declaró que es audio: un MP4 de
		// video del que se deriva el sonido también trae ftyp, y pasarlo
		// entero dejaba el video completo como "audio" sin recortar.
		return { media: source, audioOptions }
	}

	const media = await runFfmpeg(
		source,
		options,
		['-t', String(ANIMATED_STICKER_MAX_SECONDS), '-vn', '-c:a', 'libopus', '-b:a', '64k', '-f', 'ogg'],
		'ffmpeg produced empty ogg/opus audio'
	)
	audioOptions.mimetype = 'audio/ogg; codecs=opus'
	return { media, audioOptions }
}

/** Media cruda (subir/convertir) o un mensaje ya recibido del que reusar la media. */
export type AudioStickerSource =
	| WAMediaUpload
	| string
	| URL
	| proto.IMessage
	| { message?: proto.IMessage }
	| proto.Message.IStickerMessage
	| proto.Message.IAudioMessage
	| proto.Message.IImageMessage
	| proto.Message.IVideoMessage

export type AudioStickerContent = {
	sticker?: AudioStickerSource
	image?: AudioStickerSource
	video?: AudioStickerSource
	/** Mensaje citado del que tomar el visual y/o el audio si no se pasan. */
	quoted?: AudioStickerSource
	reply?: AudioStickerSource
	audio?: AudioStickerSource
	audioUrl?: AudioStickerSource
	/** Emoji del sticker; por defecto el altavoz que pone WhatsApp. */
	emojis?: string
	messageSecret?: Uint8Array
	stickerOptions?: Record<string, any>
	audioOptions?: Record<string, any>
}

export type AudioStickerMessageContent = {
	messageContextInfo: { messageSecret: Uint8Array }
	audioStickerMessage: { message: { stickerMessage: proto.Message.IStickerMessage } }
}

type MediaMessageLike = Record<string, any>

const isNil = (value: unknown): value is null | undefined => value === null || value === undefined

const withMediaDomainInfo = <T extends MediaMessageLike>(message: T): T => {
	if (!message?.mediaKey) {
		return message
	}

	return {
		...message,
		contextInfo: {
			...(message.contextInfo || {}),
			mediaDomainInfo: {
				mediaKeyDomain: proto.MediaKeyDomain.MEDIA_KEY_DOMAIN_E2EE,
				e2EeMediaKey: message.mediaKey
			}
		}
	}
}

const isBinary = (value: unknown): boolean => Buffer.isBuffer(value) || value instanceof Uint8Array

const isStream = (value: unknown): boolean =>
	!!value && typeof value === 'object' && typeof (value as { pipe?: unknown }).pipe === 'function'

const isMessageLike = (value: unknown): value is MediaMessageLike =>
	!!value && typeof value === 'object' && !isBinary(value) && !isStream(value) && !(value instanceof URL)

const messageContent = (value: unknown): MediaMessageLike | undefined => {
	if (!isMessageLike(value)) {
		return undefined
	}

	const message = (value as { message?: unknown }).message ?? value
	if (!message || typeof message !== 'object' || isBinary(message) || isStream(message)) {
		return undefined
	}

	const normalized = normalizeMessageContent(message) as MediaMessageLike | undefined
	// un audio sticker citado viene envuelto: el sticker vive dentro
	const inner = normalized?.audioStickerMessage?.message
	return inner ? messageContent(inner) : normalized
}

const mediaField = (value: unknown, field: string): MediaMessageLike | undefined => {
	const content = messageContent(value)
	return content && typeof content === 'object' ? content[field] : undefined
}

const downloadMessageMedia = async (
	message: MediaMessageLike,
	type: 'image' | 'video' | 'audio',
	options: MessageContentGenerationOptions
): Promise<Buffer> => {
	if (!message?.mediaKey || !(message.directPath || message.url)) {
		throw new Boom(`quoted ${type} has no mediaKey/url; pass the media itself instead`, { statusCode: 400 })
	}

	const stream = await downloadContentFromMessage(message, type, { options: options.options ?? {} })
	return toBuffer(stream)
}

const reuseSticker = (stickerMessage: MediaMessageLike): proto.Message.IStickerMessage => {
	if (!stickerMessage?.mediaKey || !(stickerMessage.directPath || stickerMessage.url)) {
		throw new Boom('quoted sticker has no mediaKey/url; pass the sticker media itself instead', { statusCode: 400 })
	}

	return {
		...stickerMessage,
		stickerSentTs: stickerMessage.stickerSentTs ?? Date.now()
	}
}

const reusableAudio = (audioMessage: MediaMessageLike | undefined): proto.Message.IAudioMessage | undefined => {
	if (!audioMessage?.mediaKey || !(audioMessage.directPath || audioMessage.url)) {
		return undefined
	}

	return {
		...audioMessage,
		ptt: false,
		viewOnce: false
	}
}

const directMedia = (value: unknown, mimetype: string): MediaMessageLike | undefined =>
	isMessageLike(value) &&
	value.mediaKey &&
	(value.url || value.directPath) &&
	String(value.mimetype ?? '')
		.toLowerCase()
		.startsWith(mimetype)
		? value
		: undefined

const directSticker = (value: unknown): MediaMessageLike | undefined =>
	isMessageLike(value) &&
	value.mediaKey &&
	(value.url || value.directPath) &&
	STICKER_MIMETYPES.has(String(value.mimetype ?? 'image/webp').toLowerCase())
		? value
		: undefined

const quotedAudioOf = (value: unknown): MediaMessageLike | undefined =>
	directMedia(value, 'audio/') ?? mediaField(value, 'audioMessage') ?? mediaField(value, 'stickerMessage')?.audioMessage

/**
 * Arma el payload completo de un sticker con sonido a partir de un
 * `stickerMessage` y un `audioMessage` ya subidos: wrapper
 * `audioStickerMessage`, emoji, `mediaDomainInfo` E2EE en ambos y
 * `messageSecret` propio.
 */
export const buildAudioStickerMessage = (
	stickerMessage: proto.Message.IStickerMessage,
	audioMessage: proto.Message.IAudioMessage,
	options: { emojis?: string; messageSecret?: Uint8Array } = {}
): AudioStickerMessageContent => {
	if (!stickerMessage || !audioMessage) {
		throw new Boom('buildAudioStickerMessage needs stickerMessage and audioMessage', { statusCode: 400 })
	}

	const sticker: proto.Message.IStickerMessage = withMediaDomainInfo({
		...stickerMessage,
		emojis: options.emojis ?? stickerMessage.emojis ?? '🔊',
		audioMessage: withMediaDomainInfo({ ...audioMessage })
	})
	return {
		messageContextInfo: {
			messageSecret: options.messageSecret || randomBytes(32)
		},
		audioStickerMessage: {
			message: { stickerMessage: sticker }
		}
	}
}

export const prepareAudioStickerMessage = async (
	input: AudioStickerContent,
	options: MessageContentGenerationOptions = {} as MessageContentGenerationOptions
): Promise<AudioStickerMessageContent> => {
	const content: AudioStickerContent = { ...input }
	const quoted = content.quoted ?? content.reply

	if (quoted !== null && quoted !== undefined) {
		const inner = messageContent(quoted) ?? {}
		if (isNil(content.sticker) && isNil(content.image) && isNil(content.video)) {
			if (inner.stickerMessage) {
				content.sticker = quoted
			} else if (inner.imageMessage) {
				content.image = quoted
			} else if (inner.videoMessage) {
				content.video = quoted
			}
		}

		if (isNil(content.audio) && isNil(content.audioUrl) && (inner.audioMessage || inner.stickerMessage?.audioMessage)) {
			content.audio = quoted
		}
	}

	const kinds = (['sticker', 'image', 'video'] as const).filter(
		kind => content?.[kind] !== null && content?.[kind] !== undefined
	)
	if (kinds.length !== 1) {
		throw new Boom('sendStAudioMessage needs exactly one of { sticker, image, video }', { statusCode: 400 })
	}

	const stickerOptions: Record<string, any> = { ...content.stickerOptions }
	const audioOptions: Record<string, any> = { ...content.audioOptions }
	stickerOptions.mimetype ||= 'image/webp'
	if (!STICKER_MIMETYPES.has(stickerOptions.mimetype.toLowerCase())) {
		throw new Boom('audio sticker media must be image/webp or application/was', { statusCode: 400 })
	}

	const kind = kinds[0]!
	const source = content[kind]!
	let stickerMessage: proto.Message.IStickerMessage
	let isAnimated = true
	let derivedAudio: AudioStickerSource | Buffer | undefined = content.audio ?? content.audioUrl

	if (kind === 'sticker') {
		const existing = mediaField(source, 'stickerMessage') ?? directSticker(source)
		if (existing) {
			// ya subido: se reusa tal cual, sin re-descargar ni re-subir
			stickerMessage = reuseSticker(existing)
		} else {
			stickerMessage = (
				await prepareWAMessageMedia(
					{
						sticker: mediaInput(source as WAMediaUpload),
						isAnimated,
						...stickerOptions
					},
					options
				)
			).stickerMessage!
		}
	} else if (kind === 'video') {
		let videoBuffer: Buffer | undefined
		const existing = mediaField(source, 'videoMessage')
		if (existing) {
			videoBuffer = await downloadMessageMedia(existing, 'video', options)
		}

		const visual = await videoToWebp((videoBuffer ?? source) as WAMediaUpload, options)
		stickerOptions.mimetype = 'image/webp'
		stickerOptions.width = visual.size
		stickerOptions.height = visual.size
		stickerMessage = (
			await prepareWAMessageMedia(
				{
					sticker: visual.buffer,
					isAnimated,
					...stickerOptions
				},
				options
			)
		).stickerMessage!
		if (isNil(derivedAudio)) {
			derivedAudio = videoBuffer ?? source
		}
	} else {
		const existing = mediaField(source, 'imageMessage')
		const image = existing ? await downloadMessageMedia(existing, 'image', options) : source
		const converted = await imageToWebp(image as WAMediaUpload, options)
		isAnimated = converted.isAnimated
		stickerOptions.mimetype = 'image/webp'
		if (converted.isVideo) {
			stickerOptions.width = converted.size ?? 512
			stickerOptions.height = converted.size ?? 512
		}

		stickerMessage = (
			await prepareWAMessageMedia(
				{
					sticker: converted.buffer,
					isAnimated,
					...stickerOptions
				},
				options
			)
		).stickerMessage!
	}

	stickerMessage.stickerSentTs ??= Date.now()

	let audioMessage: proto.Message.IAudioMessage
	if (isNil(derivedAudio)) {
		const reused = reusableAudio(stickerMessage.audioMessage ?? undefined)
		if (!reused) {
			throw new Boom(
				'sendStAudioMessage needs { audio }, { audioUrl }, a quoted audio, or a video to take the sound from',
				{ statusCode: 400 }
			)
		}

		audioMessage = reused
	} else {
		const reused = reusableAudio(quotedAudioOf(derivedAudio))
		if (reused) {
			// ya subido: se reusa tal cual, sin re-descargar ni re-subir
			audioMessage = reused
		} else {
			const videoMessage = mediaField(derivedAudio, 'videoMessage')
			const audio = videoMessage ? await downloadMessageMedia(videoMessage, 'video', options) : derivedAudio
			const preparedAudio = await prepareAudio(audio as WAMediaUpload, audioOptions, options)
			audioMessage = (
				await prepareWAMessageMedia(
					{
						audio: preparedAudio.media,
						...preparedAudio.audioOptions,
						ptt: false
					},
					options
				)
			).audioMessage!
		}
	}

	return buildAudioStickerMessage(stickerMessage, audioMessage, {
		emojis: content.emojis,
		messageSecret: content.messageSecret
	})
}
