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
 * - El bot aporta lo que Elaina da por hecho: el proto. El WAProto de
 *   Baileys2027 NO tiene el campo `Message.audioStickerMessage` (134) ni
 *   `StickerMessage.audioMessage` (26); el bot lo resolvió a mano con un
 *   wrapper protobuf codificado a mano + parche del encoder
 *   (`buildSoundStickerWrapper` / `installSoundStickerEncoder`).
 * - Por eso este port devuelve la misma forma que Elaina, pero en el cable
 *   los campos se pierden hasta que se sincronice el WAProto: hay que
 *   combinarlo con el encoder del bot (PR #450) o esperar al proto sync.
 *   La asignación de `audioMessage` va con cast por ese mismo motivo.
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
import { PassThrough } from 'stream'
import type { AnyMediaMessageContent, MessageContentGenerationOptions, WAMediaUpload, WAMessageContent } from '../Types'
import { prepareWAMessageMedia } from './messages.js'
import { getImageProcessingLibrary, getStream, toBuffer } from './messages-media.js'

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
	typeof value === 'string' || value instanceof URL ? { url: value } : (value as WAMediaUpload)

const isWebp = (buffer: Buffer): boolean =>
	buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP'

const isAnimatedWebp = (buffer: Buffer): boolean => {
	let offset = 12
	while (offset + 8 <= buffer.length) {
		const chunk = buffer.toString('ascii', offset, offset + 4)
		const size = buffer.readUInt32LE(offset + 4)
		if (chunk === 'ANIM' || chunk === 'ANMF') {
			return true
		}

		if (chunk === 'VP8X' && offset + 8 < buffer.length && (buffer[offset + 8] ?? 0) & 0x02) {
			return true
		}

		offset += 8 + size + (size % 2)
	}

	return false
}

const runFfmpeg = async (
	media: WAMediaUpload | Buffer,
	options: MessageContentGenerationOptions,
	outputOptions: string[],
	errorMessage: string
): Promise<Buffer> => {
	const ffmpeg = await loadFfmpeg()
	const { stream } = await getStream(mediaInput(media as WAMediaUpload), options.options)
	const output = new PassThrough()
	const chunks: Buffer[] = []
	output.on('data', chunk => chunks.push(chunk as Buffer))
	await new Promise<void>((resolve, reject) => {
		output.on('end', resolve)
		output.on('error', reject)
		ffmpeg(stream).outputOptions(outputOptions).on('error', reject).pipe(output, { end: true })
	})
	const buffer = Buffer.concat(chunks)
	if (!buffer.length) {
		throw new Boom(errorMessage, { statusCode: 400 })
	}

	return buffer
}

const videoToWebp = (video: WAMediaUpload, options: MessageContentGenerationOptions): Promise<Buffer> =>
	runFfmpeg(
		video,
		options,
		[
			'-vf',
			'format=rgba,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
			'-c:v',
			'libwebp_anim',
			'-lossless',
			'0',
			'-q:v',
			'75',
			'-loop',
			'0',
			'-an',
			'-f',
			'webp'
		],
		'ffmpeg produced an empty animated sticker'
	)

const imageToWebp = async (
	image: WAMediaUpload,
	options: MessageContentGenerationOptions
): Promise<{ buffer: Buffer; isAnimated: boolean; isVideo: boolean }> => {
	const { stream } = await getStream(mediaInput(image), options.options)
	const source = await toBuffer(stream)
	if (isWebp(source)) {
		return { buffer: source, isAnimated: isAnimatedWebp(source), isVideo: false }
	}

	if (source.length >= 12 && source.toString('ascii', 4, 8) === 'ftyp') {
		return { buffer: await videoToWebp(source, options), isAnimated: true, isVideo: true }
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

	if (source.length >= 12 && source.toString('ascii', 4, 8) === 'ftyp') {
		if (
			!AUDIO_MIMETYPES.has(audioOptions.mimetype?.toLowerCase()) ||
			audioOptions.mimetype === 'audio/ogg; codecs=opus'
		) {
			audioOptions.mimetype = 'audio/mp4'
		}

		return { media: source, audioOptions }
	}

	const media = await runFfmpeg(
		source,
		options,
		['-vn', '-c:a', 'libopus', '-b:a', '64k', '-f', 'ogg'],
		'ffmpeg produced empty ogg/opus audio'
	)
	audioOptions.mimetype = 'audio/ogg; codecs=opus'
	return { media, audioOptions }
}

export type AudioStickerContent = {
	sticker?: WAMediaUpload
	image?: WAMediaUpload
	video?: WAMediaUpload
	audio?: WAMediaUpload
	audioUrl?: WAMediaUpload
	stickerOptions?: Record<string, any>
	audioOptions?: Record<string, any>
}

/**
 * Forma del mensaje con sonido. `audioStickerMessage` (campo 134) no existe
 * aún en el WAProto de Baileys2027: el objeto se devuelve tal cual y el
 * codificador protobuf lo descarta hasta el proto sync (o hasta pasarlo por
 * el encoder del bot, PR #450).
 */
export type AudioStickerMessageContent = {
	audioStickerMessage: { message: WAMessageContent }
}

export const prepareAudioStickerMessage = async (
	content: AudioStickerContent,
	options: MessageContentGenerationOptions = {} as MessageContentGenerationOptions
): Promise<AudioStickerMessageContent> => {
	const kinds = (['sticker', 'image', 'video'] as const).filter(
		kind => content?.[kind] !== null && content?.[kind] !== undefined
	)
	if (kinds.length !== 1) {
		throw new Boom('sendStAudioMessage needs exactly one of { sticker, image, video }', { statusCode: 400 })
	}

	const audio = content.audio ?? content.audioUrl
	if (audio === null || audio === undefined) {
		throw new Boom('sendStAudioMessage needs { audio } or { audioUrl }', { statusCode: 400 })
	}

	const stickerOptions: Record<string, any> = { ...content.stickerOptions }
	const audioOptions: Record<string, any> = { ...content.audioOptions }
	stickerOptions.mimetype ||= 'image/webp'
	if (!STICKER_MIMETYPES.has(stickerOptions.mimetype.toLowerCase())) {
		throw new Boom('audio sticker media must be image/webp or application/was', { statusCode: 400 })
	}

	const kind = kinds[0]!
	let visual: WAMediaUpload
	let isAnimated = true
	if (kind === 'video') {
		visual = await videoToWebp(content[kind] as WAMediaUpload, options)
		stickerOptions.mimetype = 'image/webp'
		stickerOptions.width = 512
		stickerOptions.height = 512
	} else if (kind === 'image') {
		const converted = await imageToWebp(content[kind] as WAMediaUpload, options)
		visual = converted.buffer
		isAnimated = converted.isAnimated
		stickerOptions.mimetype = 'image/webp'
		if (converted.isVideo) {
			stickerOptions.width = 512
			stickerOptions.height = 512
		}
	} else {
		visual = mediaInput(content[kind] as WAMediaUpload)
	}

	const preparedAudio = await prepareAudio(audio, audioOptions, options)
	const [sticker, sound] = await Promise.all([
		prepareWAMessageMedia(
			{
				sticker: visual,
				isAnimated,
				...stickerOptions
			} as AnyMediaMessageContent,
			options
		),
		prepareWAMessageMedia(
			{
				audio: preparedAudio.media,
				...preparedAudio.audioOptions,
				ptt: false
			} as AnyMediaMessageContent,
			options
		)
	])
	sticker.stickerMessage!.stickerSentTs ??= Date.now()
	// `StickerMessage.audioMessage` (campo 26) no existe en el WAProto de
	// Baileys2027: el cast evita el error de tipos; en el cable hace falta el
	// proto sync o el encoder del bot (PR #450).
	;(sticker.stickerMessage as unknown as Record<string, unknown>).audioMessage = sound.audioMessage
	return { audioStickerMessage: { message: sticker } }
}
