import { Boom } from '@hapi/boom'
import { createHash, randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import { type Transform } from 'stream'
import { proto } from '../../WAProto/index.js'
import {
	CALL_AUDIO_PREFIX,
	CALL_VIDEO_PREFIX,
	MEDIA_KEYS,
	type MediaType,
	URL_REGEX,
	WA_DEFAULT_EPHEMERAL
} from '../Defaults'
import type {
	AnyMediaMessageContent,
	AnyMessageContent,
	DownloadableMessage,
	InteractiveButton,
	InteractiveOffer,
	MessageContentGenerationOptions,
	MessageGenerationOptions,
	MessageGenerationOptionsFromContent,
	MessageUserReceipt,
	MessageWithContextInfo,
	StickerPackMessageOptions,
	WAMediaUpload,
	WAMessage,
	WAMessageContent,
	WAMessageKey,
	WASendableProduct,
	WATextMessage
} from '../Types'
import { WAMessageStatus, WAProto } from '../Types'
import { areJidsSameUser, isJidGroup, isJidNewsletter, isJidStatusBroadcast, jidNormalizedUser } from '../WABinary'
import { sha256 } from './crypto'
import { generateMessageIDV2, getKeyAuthor, unixTimestampSeconds } from './generics'
import type { ILogger } from './logger'
import { getVideoMetadata, isAnimatedWebp } from './media-metadata'
import {
	downloadContentFromMessage,
	encryptedStream,
	extractImageThumb,
	generateThumbnail,
	getAudioDuration,
	getAudioWaveform,
	getImageProcessingLibrary,
	getRawMediaUploadData,
	getStream,
	type MediaDownloadOptions,
	toBuffer
} from './messages-media'
import { shouldIncludeReportingToken } from './reporting-utils'
import { zip } from './zip'

type ExtractByKey<T, K extends PropertyKey> = T extends Record<K, any> ? T : never
type RequireKey<T, K extends keyof T> = T & {
	[P in K]-?: Exclude<T[P], null | undefined>
}

type WithKey<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? RequireKey<T, K> : never) : never

type MediaUploadData = {
	media: WAMediaUpload
	caption?: string
	ptt?: boolean
	ptv?: boolean
	seconds?: number
	gifPlayback?: boolean
	fileName?: string
	jpegThumbnail?: string
	mimetype?: string
	width?: number
	height?: number
	waveform?: Uint8Array
	backgroundArgb?: number
}

const MIMETYPE_MAP: { [T in MediaType]?: string } = {
	image: 'image/jpeg',
	video: 'video/mp4',
	document: 'application/pdf',
	audio: 'audio/ogg; codecs=opus',
	sticker: 'image/webp',
	'product-catalog-image': 'image/jpeg'
}

const MessageTypeProto = {
	image: WAProto.Message.ImageMessage,
	video: WAProto.Message.VideoMessage,
	audio: WAProto.Message.AudioMessage,
	sticker: WAProto.Message.StickerMessage,
	document: WAProto.Message.DocumentMessage
} as const

/**
 * Uses a regex to test whether the string contains a URL, and returns the URL if it does.
 * @param text eg. hello https://google.com
 * @returns the URL, eg. https://google.com
 */
export const extractUrlFromText = (text: string) => text.match(URL_REGEX)?.[0]

export const generateLinkPreviewIfRequired = async (
	text: string,
	getUrlInfo: MessageGenerationOptions['getUrlInfo'],
	logger: MessageGenerationOptions['logger']
) => {
	const url = extractUrlFromText(text)
	if (!!getUrlInfo && url) {
		try {
			const urlInfo = await getUrlInfo(url)
			return urlInfo
		} catch (error: any) {
			// ignore if fails
			logger?.warn({ trace: error.stack }, 'url generation failed')
		}
	}
}

/**
 * Título neutro por defecto para los mensajes de producto y de canción.
 * Port de Elaina (src/Utils/messages.js): allí el valor por defecto era su
 * LIBRARY_NAME ('rexxhayanasi/elaina-baileys'); aquí no se anuncia la
 * librería de origen.
 */
const DEFAULT_MESSAGE_TITLE = 'Baileys'

const trimEmptyValues = <T extends Record<string, unknown>>(object: T): T => {
	for (const key of Object.keys(object)) {
		if (object[key] === undefined) {
			delete object[key]
		}
	}

	return object
}

/**
 * Port de Elaina (src/Utils/messages.js): `songThumbnail`.
 * externalAdReply quiere la portada como bytes jpeg, y una portada completa
 * pesa demasiado para una miniatura, así que se reescala cuando hay una
 * librería de imágenes y se pasa tal cual cuando no la hay.
 */
const songThumbnail = async (artwork: WAMediaUpload, width: number, logger?: ILogger) => {
	const source = Buffer.isBuffer(artwork)
		? artwork
		: await toBuffer(await getStream(artwork).then(({ stream }) => stream))
	try {
		const { buffer } = await extractImageThumb(source, width)
		return buffer
	} catch (error: any) {
		logger?.warn({ trace: error?.message }, 'could not downscale the song artwork, sending it whole')
		return source
	}
}

/**
 * Port de Elaina (src/Utils/messages.js): `prepareLinkThumbnail`.
 * Construye la miniatura de un link preview: una pequeña (`jpegThumbnail`)
 * y, si `upload` es true, la de alta calidad subida al servidor de medios
 * (`highQualityThumbnail`, con directPath/mediaKey/hashes/dimensiones).
 * Sin librería de imágenes no se puede medir ni reescalar: la tarjeta se
 * queda pequeña con la imagen original como miniatura.
 */
export const prepareLinkThumbnail = async (
	image: WAMediaUpload,
	options: MessageContentGenerationOptions,
	{ thumbnailWidth = 640, upload = true }: { thumbnailWidth?: number; upload?: boolean } = {}
): Promise<{
	jpegThumbnail: Buffer
	highQualityThumbnail?: {
		directPath: string
		mediaKey: Uint8Array
		mediaKeyTimestamp: number
		fileSha256: Buffer
		fileEncSha256: Buffer
		width?: number
		height?: number
	}
}> => {
	if (upload && typeof options?.upload !== 'function') {
		throw new Boom('a large link thumbnail has to be uploaded, so this needs an upload function', {
			statusCode: 400
		})
	}

	const source = Buffer.isBuffer(image) ? image : await toBuffer(await getStream(image).then(({ stream }) => stream))
	let full: Buffer
	let width: number
	let height: number
	try {
		const probe = await extractImageThumb(source, thumbnailWidth)
		const original = probe.original
		const originalWidth = original.width ?? thumbnailWidth
		width = Math.min(thumbnailWidth, originalWidth)
		height = Math.round(((original.height ?? originalWidth) * width) / originalWidth)
		full = width === thumbnailWidth ? probe.buffer : (await extractImageThumb(source, width)).buffer
	} catch (error: any) {
		options.logger?.warn(
			{ trace: error?.message },
			'no image library could measure the link thumbnail, so the card stays small'
		)
		return { jpegThumbnail: source }
	}

	let jpegThumbnail: Buffer
	try {
		jpegThumbnail = (await extractImageThumb(source, Math.min(192, width))).buffer
	} catch {
		jpegThumbnail = full
	}

	if (!upload) {
		return { jpegThumbnail }
	}

	const blob = await encryptedStream(full, 'thumbnail-link', {
		logger: options.logger,
		opts: options.options
	})
	let result: { directPath: string }
	try {
		result = await options.upload(blob.encFilePath, {
			fileEncSha256B64: blob.fileEncSha256.toString('base64'),
			mediaType: 'thumbnail-link',
			timeoutMs: options.mediaUploadTimeoutMs
		})
	} finally {
		fs.unlink(blob.encFilePath).catch(() => options.logger?.warn('failed to remove tmp file'))
	}

	return {
		jpegThumbnail,
		highQualityThumbnail: {
			directPath: result.directPath,
			mediaKey: blob.mediaKey,
			mediaKeyTimestamp: unixTimestampSeconds(),
			fileSha256: blob.fileSha256,
			fileEncSha256: blob.fileEncSha256,
			width,
			height
		}
	}
}

/**
 * Port de Elaina (src/Utils/messages.js): `getPollOptionHash`.
 * Hash de una opción de encuesta con foto: sha256 del sha256 del nombre
 * concatenado con el fileSha256 de la imagen en base64.
 */
export const getPollOptionHash = (optionName: string, fileSha256?: Uint8Array | Buffer | null) => {
	const nameHash = createHash('sha256').update(String(optionName), 'utf-8').digest('hex')
	const fileHash = fileSha256 ? Buffer.from(fileSha256).toString('base64') : ''
	return createHash('sha256')
		.update(nameHash + fileHash, 'utf-8')
		.digest('hex')
}

/**
 * Port de Elaina (src/Utils/messages.js): `prepareProductMessage`.
 * Arma el `productMessage`: exige `businessOwnerJid`, sube la portada
 * (de `message.image` o de `product.productImage`) y rellena los valores
 * por defecto del producto (moneda IDR, precio 1000, título neutro) que el
 * llamador puede sobreescribir en `message.product`.
 */
const prepareProductMessage = async (
	message: {
		product: WASendableProduct
		businessOwnerJid?: string
		body?: string
		footer?: string
		image?: WAMediaUpload
	},
	options: MessageContentGenerationOptions
): Promise<proto.Message.IProductMessage> => {
	if (!message.businessOwnerJid) {
		throw new Boom('"businessOwnerJid" is missing from the content', { statusCode: 400 })
	}

	const { imageMessage } = await prepareWAMessageMedia(
		{ image: message.image || message.product.productImage },
		options
	)

	const content: proto.Message.IProductMessage = {
		businessOwnerJid: message.businessOwnerJid,
		body: message.body,
		footer: message.footer,
		product: {
			currencyCode: 'IDR',
			priceAmount1000: 1000,
			title: DEFAULT_MESSAGE_TITLE,
			...message.product,
			productImage: imageMessage
		}
	}
	return content
}

const assertColor = async (color: any) => {
	let assertedColor
	if (typeof color === 'number') {
		assertedColor = color > 0 ? color : 0xffffffff + Number(color) + 1
	} else {
		let hex = color.trim().replace('#', '')
		if (hex.length <= 6) {
			hex = 'FF' + hex.padStart(6, '0')
		}

		assertedColor = parseInt(hex, 16)
		return assertedColor
	}
}

export const prepareWAMessageMedia = async (
	message: AnyMediaMessageContent,
	options: MessageContentGenerationOptions
) => {
	const logger = options.logger

	let mediaType: (typeof MEDIA_KEYS)[number] | undefined
	for (const key of MEDIA_KEYS) {
		if (key in message) {
			mediaType = key
		}
	}

	if (!mediaType) {
		throw new Boom('Invalid media type', { statusCode: 400 })
	}

	const uploadData: MediaUploadData = {
		...message,
		media: (message as any)[mediaType]
	}
	delete (uploadData as any)[mediaType]
	// check if cacheable + generate cache key
	const cacheableKey =
		typeof uploadData.media === 'object' &&
		'url' in uploadData.media &&
		!!uploadData.media.url &&
		!!options.mediaCache &&
		mediaType + ':' + uploadData.media.url.toString()

	if (mediaType === 'document' && !uploadData.fileName) {
		uploadData.fileName = 'file'
	}

	if (!uploadData.mimetype) {
		uploadData.mimetype = MIMETYPE_MAP[mediaType]
	}

	if (cacheableKey) {
		const mediaBuff = await options.mediaCache!.get<Buffer>(cacheableKey)
		if (mediaBuff) {
			logger?.debug({ cacheableKey }, 'got media cache hit')

			const obj = proto.Message.decode(mediaBuff)
			const key = `${mediaType}Message`

			Object.assign(obj[key as keyof proto.Message]!, { ...uploadData, media: undefined })

			return obj
		}
	}

	const isNewsletter = !!options.jid && isJidNewsletter(options.jid)
	if (isNewsletter) {
		logger?.info({ key: cacheableKey }, 'Preparing raw media for newsletter')
		const { filePath, fileSha256, fileLength } = await getRawMediaUploadData(
			uploadData.media,
			options.mediaTypeOverride || mediaType,
			logger
		)

		const fileSha256B64 = fileSha256.toString('base64')
		const { mediaUrl, directPath } = await options.upload(filePath, {
			fileEncSha256B64: fileSha256B64,
			mediaType: mediaType,
			timeoutMs: options.mediaUploadTimeoutMs
		})

		await fs.unlink(filePath)

		const obj = WAProto.Message.fromObject({
			// todo: add more support here
			[`${mediaType}Message`]: (MessageTypeProto as any)[mediaType].fromObject({
				url: mediaUrl,
				directPath,
				fileSha256,
				fileLength,
				...uploadData,
				media: undefined
			})
		})

		if (uploadData.ptv) {
			obj.ptvMessage = obj.videoMessage
			delete obj.videoMessage
		}

		if (obj.stickerMessage) {
			obj.stickerMessage.stickerSentTs = Date.now()
		}

		if (cacheableKey) {
			logger?.debug({ cacheableKey }, 'set cache')
			await options.mediaCache!.set(cacheableKey, WAProto.Message.encode(obj).finish())
		}

		return obj
	}

	const requiresDurationComputation = mediaType === 'audio' && typeof uploadData.seconds === 'undefined'
	const requiresThumbnailComputation =
		(mediaType === 'image' || mediaType === 'video') && typeof uploadData['jpegThumbnail'] === 'undefined'
	const requiresWaveformProcessing =
		mediaType === 'audio' && uploadData.ptt === true && typeof uploadData.waveform === 'undefined'
	const requiresAudioBackground = options.backgroundColor && mediaType === 'audio' && uploadData.ptt === true
	const requiresVideoMetadata =
		mediaType === 'video' && (typeof uploadData.seconds === 'undefined' || !uploadData.width || !uploadData.height)
	const requiresOriginalForSomeProcessing =
		requiresDurationComputation || requiresThumbnailComputation || requiresVideoMetadata
	const { mediaKey, encFilePath, originalFilePath, fileEncSha256, fileSha256, fileLength } = await encryptedStream(
		uploadData.media,
		options.mediaTypeOverride || mediaType,
		{
			logger,
			saveOriginalFileIfRequired: requiresOriginalForSomeProcessing,
			opts: options.options
		}
	)

	const fileEncSha256B64 = fileEncSha256.toString('base64')
	const [{ mediaUrl, directPath }] = await Promise.all([
		(async () => {
			const result = await options.upload(encFilePath, {
				fileEncSha256B64,
				mediaType,
				timeoutMs: options.mediaUploadTimeoutMs
			})
			logger?.debug({ mediaType, cacheableKey }, 'uploaded media')
			return result
		})(),
		(async () => {
			try {
				if (requiresThumbnailComputation) {
					const { thumbnail, originalImageDimensions } = await generateThumbnail(
						originalFilePath!,
						mediaType as 'image' | 'video',
						options
					)
					uploadData.jpegThumbnail = thumbnail
					if (!uploadData.width && originalImageDimensions) {
						uploadData.width = originalImageDimensions.width
						uploadData.height = originalImageDimensions.height
						logger?.debug('set dimensions')
					}

					logger?.debug('generated thumbnail')
				}

				if (requiresDurationComputation) {
					uploadData.seconds = await getAudioDuration(originalFilePath!)
					logger?.debug('computed audio duration')
				}

				if (requiresVideoMetadata) {
					const videoMetadata = await getVideoMetadata(originalFilePath!)
					if (typeof uploadData.seconds === 'undefined' && videoMetadata?.seconds) {
						uploadData.seconds = videoMetadata.seconds
					}

					if (!uploadData.width && videoMetadata?.width && videoMetadata?.height) {
						uploadData.width = videoMetadata.width
						uploadData.height = videoMetadata.height
					}

					logger?.debug('computed video metadata')
				}

				if (requiresWaveformProcessing) {
					uploadData.waveform = await getAudioWaveform(originalFilePath!, logger)
					logger?.debug('processed waveform')
				}

				if (requiresAudioBackground) {
					uploadData.backgroundArgb = await assertColor(options.backgroundColor)
					logger?.debug('computed backgroundColor audio status')
				}
			} catch (error) {
				logger?.warn({ trace: (error as any).stack }, 'failed to obtain extra info')
			}
		})()
	]).finally(async () => {
		try {
			await fs.unlink(encFilePath)
			if (originalFilePath) {
				await fs.unlink(originalFilePath)
			}

			logger?.debug('removed tmp files')
		} catch (error) {
			logger?.warn('failed to remove tmp file')
		}
	})

	const obj = WAProto.Message.fromObject({
		[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
			url: mediaUrl,
			directPath,
			mediaKey,
			fileEncSha256,
			fileSha256,
			fileLength,
			mediaKeyTimestamp: unixTimestampSeconds(),
			...uploadData,
			media: undefined
		})
	})

	if (uploadData.ptv) {
		obj.ptvMessage = obj.videoMessage
		delete obj.videoMessage
	}

	if (cacheableKey) {
		logger?.debug({ cacheableKey }, 'set cache')
		await options.mediaCache!.set(cacheableKey, WAProto.Message.encode(obj).finish())
	}

	return obj
}

export const prepareDisappearingMessageSettingContent = (ephemeralExpiration?: number) => {
	ephemeralExpiration = ephemeralExpiration || 0
	const content: WAMessageContent = {
		ephemeralMessage: {
			message: {
				protocolMessage: {
					type: WAProto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
					ephemeralExpiration
				}
			}
		}
	}
	return WAProto.Message.fromObject(content)
}

/**
 * Generate forwarded message content like WA does
 * @param message the message to forward
 * @param options.forceForward will show the message as forwarded even if it is from you
 */
export const generateForwardMessageContent = (message: WAMessage, forceForward?: boolean) => {
	let content = message.message
	if (!content) {
		throw new Boom('no content in message', { statusCode: 400 })
	}

	// hacky copy
	content = normalizeMessageContent(content)
	content = proto.Message.decode(proto.Message.encode(content!).finish())

	let key = Object.keys(content)[0] as keyof proto.IMessage

	let score = (content?.[key] as { contextInfo: proto.IContextInfo })?.contextInfo?.forwardingScore || 0
	score += message.key.fromMe && !forceForward ? 0 : 1
	if (key === 'conversation') {
		content.extendedTextMessage = { text: content[key] }
		delete content.conversation

		key = 'extendedTextMessage'
	}

	const key_ = content?.[key] as { contextInfo: proto.IContextInfo }
	if (score > 0) {
		key_.contextInfo = { forwardingScore: score, isForwarded: true }
	} else {
		key_.contextInfo = {}
	}

	return content
}

export const hasNonNullishProperty = <K extends PropertyKey>(
	message: AnyMessageContent,
	key: K
): message is ExtractByKey<AnyMessageContent, K> => {
	return (
		typeof message === 'object' &&
		message !== null &&
		key in message &&
		(message as any)[key] !== null &&
		(message as any)[key] !== undefined
	)
}

function hasOptionalProperty<T, K extends PropertyKey>(obj: T, key: K): obj is WithKey<T, K> {
	return typeof obj === 'object' && obj !== null && key in obj && (obj as any)[key] !== null
}

const STICKER_PACK_CONCURRENCY_LIMIT = 15

const isWebPBuffer = (buffer: Buffer): boolean =>
	buffer.length >= 12 &&
	buffer[0] === 0x52 &&
	buffer[1] === 0x49 &&
	buffer[2] === 0x46 &&
	buffer[3] === 0x46 &&
	buffer[8] === 0x57 &&
	buffer[9] === 0x45 &&
	buffer[10] === 0x42 &&
	buffer[11] === 0x50

/**
 * Prepara un paquete de stickers para enviar (máx. 60 stickers, exige portada).
 * Convierte cada sticker a WebP 512x512, los empaqueta en un ZIP, lo sube
 * cifrado y devuelve el StickerPackMessage listo para enviar.
 */
export const prepareStickerPackMessage = async (
	message: StickerPackMessageOptions,
	options: MessageContentGenerationOptions
) => {
	const { cover, stickers = [], name = '📦 Sticker Pack', publisher = '', description = '' } = message
	if (stickers.length > 60) {
		throw new Boom('Sticker pack exceeds the maximum limit of 60 stickers', { statusCode: 400 })
	}

	if (stickers.length === 0) {
		throw new Boom('Sticker pack must contain at least one sticker', { statusCode: 400 })
	}

	if (!cover) {
		throw new Boom('Sticker pack must contain a cover', { statusCode: 400 })
	}

	const logger = options.logger
	let cacheableKey: string | false = false
	if (Array.isArray(stickers) && stickers.length && options.mediaCache) {
		const urls: string[] = []
		for (const s of stickers) {
			if (typeof s.data === 'object' && (s.data as any)?.url) {
				urls.push((s.data as any).url)
			}
		}

		if (urls.length > 0) {
			cacheableKey = 'sticker:' + urls.join('@')
		}
	}

	if (cacheableKey) {
		const mediaBuff = await options.mediaCache!.get<Buffer>(cacheableKey)
		if (mediaBuff) {
			logger?.debug({ cacheableKey }, 'got media cache hit')
			return proto.Message.StickerPackMessage.decode(mediaBuff)
		}
	}

	const lib = await getImageProcessingLibrary()
	const hasSharp = 'sharp' in lib && !!(lib as any).sharp?.default
	const hasJimp = 'jimp' in lib && !!(lib as any).jimp?.Jimp

	const stickerPackIdValue = generateMessageIDV2()
	const stickerData: Record<string, [Uint8Array, { level: number }]> = {}
	const stickerMetadata = new Array(stickers.length)
	for (let i = 0; i < stickers.length; i += STICKER_PACK_CONCURRENCY_LIMIT) {
		const promises: Promise<void>[] = []
		const chunkEnd = Math.min(i + STICKER_PACK_CONCURRENCY_LIMIT, stickers.length)
		for (let j = i; j < chunkEnd; j++) {
			promises.push(
				(async index => {
					const sticker = stickers[index]!
					const { stream } = await getStream(sticker.data)
					const buffer = await toBuffer(stream)
					let webpBuffer: Buffer
					let isAnimated = false
					if (isWebPBuffer(buffer)) {
						webpBuffer = buffer
						isAnimated = isAnimatedWebp(buffer)
					} else if (hasSharp) {
						webpBuffer = await (lib as any).sharp
							.default(buffer)
							.resize(512, 512, { fit: 'inside' })
							.webp({ quality: 80 })
							.toBuffer()
					} else if (hasJimp) {
						const jimpImage = await (lib as any).jimp.Jimp.read(buffer)
						webpBuffer = await jimpImage.resize({ w: 512, h: 512 }).getBuffer('image/webp', { quality: 80 })
					} else {
						throw new Boom(
							`Sticker at index ${index} is not in WebP format, and no image processing library (sharp or jimp) is available to convert it.`,
							{ statusCode: 400 }
						)
					}

					if (webpBuffer.length > 1024 * 1024) {
						throw new Boom(`Sticker at index ${index} exceeds the 1MB size limit`, { statusCode: 400 })
					}

					const hash = sha256(webpBuffer).toString('base64').replace(/\//g, '-')
					const fileName = `${hash}.webp`
					stickerData[fileName] = [new Uint8Array(webpBuffer), { level: 0 }]
					stickerMetadata[index] = {
						fileName,
						mimetype: 'image/webp',
						isAnimated,
						emojis: sticker.emojis || ['✨'],
						accessibilityLabel: sticker.accessibilityLabel || '‎'
					}
				})(j)
			)
		}

		await Promise.all(promises)
	}

	const trayIconFileName = `${stickerPackIdValue}.webp`
	const { stream: coverStream } = await getStream(cover)
	const coverBuffer = await toBuffer(coverStream)
	let coverWebpBuffer: Buffer
	if (isWebPBuffer(coverBuffer)) {
		coverWebpBuffer = coverBuffer
	} else if (hasSharp) {
		coverWebpBuffer = await (lib as any).sharp
			.default(coverBuffer)
			.resize(512, 512, { fit: 'inside' })
			.webp({ quality: 80 })
			.toBuffer()
	} else if (hasJimp) {
		const jimpImage = await (lib as any).jimp.Jimp.read(coverBuffer)
		coverWebpBuffer = await jimpImage.resize({ w: 512, h: 512 }).getBuffer('image/webp', { quality: 80 })
	} else {
		throw new Boom(
			'Cover image is not in WebP format, and no image processing library (sharp or jimp) is available to convert it.',
			{ statusCode: 400 }
		)
	}

	stickerData[trayIconFileName] = [new Uint8Array(coverWebpBuffer), { level: 0 }]

	const zipBuffer = await new Promise<Buffer>((resolve, reject) => {
		zip(stickerData, (error, data) => (error ? reject(error) : resolve(Buffer.from(data!))))
	})
	const stickerPackUpload = await encryptedStream(zipBuffer, 'sticker-pack', { logger, opts: options.options })
	let stickerPackUploadResult: any
	try {
		stickerPackUploadResult = await options.upload(stickerPackUpload.encFilePath, {
			fileEncSha256B64: stickerPackUpload.fileEncSha256.toString('base64'),
			mediaType: 'sticker-pack',
			timeoutMs: options.mediaUploadTimeoutMs
		})
	} finally {
		fs.unlink(stickerPackUpload.encFilePath).catch(() => logger?.warn('failed to remove tmp file'))
	}

	const obj: any = {
		name,
		publisher,
		stickerPackId: stickerPackIdValue,
		packDescription: description,
		stickerPackOrigin: proto.Message.StickerPackMessage.StickerPackOrigin.USER_CREATED,
		stickerPackSize: zipBuffer.length,
		stickers: stickerMetadata,
		fileSha256: stickerPackUpload.fileSha256,
		fileEncSha256: stickerPackUpload.fileEncSha256,
		mediaKey: stickerPackUpload.mediaKey,
		directPath: stickerPackUploadResult.directPath,
		fileLength: stickerPackUpload.fileLength,
		mediaKeyTimestamp: unixTimestampSeconds(),
		trayIconFileName
	}

	try {
		let thumbnailBuffer: Buffer | undefined
		if (hasSharp) {
			thumbnailBuffer = await (lib as any).sharp.default(coverBuffer).resize(252, 252).jpeg().toBuffer()
		} else if (hasJimp) {
			const jimpImage = await (lib as any).jimp.Jimp.read(coverBuffer)
			thumbnailBuffer = await jimpImage.resize({ w: 252, h: 252 }).getBuffer('image/jpeg')
		} else {
			thumbnailBuffer = coverWebpBuffer
		}

		if (!thumbnailBuffer || thumbnailBuffer.length === 0) {
			throw new Error('Failed to generate thumbnail buffer')
		}

		const thumbUpload = await encryptedStream(thumbnailBuffer, 'thumbnail-sticker-pack', {
			logger,
			opts: options.options,
			mediaKey: stickerPackUpload.mediaKey
		})
		let thumbUploadResult: any
		try {
			thumbUploadResult = await options.upload(thumbUpload.encFilePath, {
				fileEncSha256B64: thumbUpload.fileEncSha256.toString('base64'),
				mediaType: 'thumbnail-sticker-pack',
				timeoutMs: options.mediaUploadTimeoutMs
			})
		} finally {
			fs.unlink(thumbUpload.encFilePath).catch(() => logger?.warn('failed to remove tmp file'))
		}

		Object.assign(obj, {
			thumbnailDirectPath: thumbUploadResult.directPath,
			thumbnailSha256: thumbUpload.fileSha256,
			thumbnailEncSha256: thumbUpload.fileEncSha256,
			thumbnailHeight: 252,
			thumbnailWidth: 252,
			imageDataHash: sha256(thumbnailBuffer).toString('base64')
		})
	} catch (error) {
		logger?.warn(`Thumbnail generation failed: ${error}`)
	}

	if (cacheableKey) {
		logger?.debug({ cacheableKey }, 'set cache (background)')
		await options.mediaCache!.set(cacheableKey, WAProto.Message.StickerPackMessage.encode(obj).finish())
	}

	return WAProto.Message.StickerPackMessage.fromObject(obj)
}

/** Vencimiento de oferta en segundos epoch; acepta segundos o milisegundos. */
export const normalizeOfferExpiration = (offer: InteractiveOffer): number => {
	const raw = offer.expiration_time_ms ?? offer.expirationTime ?? offer.expiration_time ?? 0
	if (!raw || !Number.isFinite(raw)) {
		return 0
	}

	// epoch en ms supera 1e11 hasta el año 5138; en segundos no llega ahí
	return raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw)
}

/** Serializa el atajo `offer` como `limited_time_offer` de `messageParamsJson`. */
export const buildLimitedTimeOffer = (offer: InteractiveOffer) => ({
	text: offer.text ?? '',
	url: offer.url ?? '',
	copy_code: offer.copyCode ?? offer.copy_code ?? '',
	expiration_time: normalizeOfferExpiration(offer)
})

/**
 * Resuelve un botón interactivo en crudo a `{ name, buttonParamsJson }`:
 * ya resuelto pasa tal cual, `single_select` acepta `{ title, sections }`
 * sin serializar, `{ name, params }` serializa `params` y el resto cae a
 * quick-reply con `{ id, displayText }`.
 */
export const resolveInteractiveButton = (button: InteractiveButton) => {
	if (button.name && button.buttonParamsJson !== undefined) {
		return { name: button.name, buttonParamsJson: button.buttonParamsJson }
	}

	if (button.name === 'single_select' || (!button.name && button.sections)) {
		const params = (button.params ?? {}) as Record<string, unknown>
		const sections = button.sections ?? (params.sections as InteractiveButton['sections']) ?? []
		return {
			name: 'single_select',
			buttonParamsJson: JSON.stringify({
				...params,
				title: button.title ?? button.buttonText ?? params.title ?? button.displayText ?? button.text ?? '',
				sections: sections.map(section => ({
					title: section.title,
					rows: (section.rows ?? []).map(row => ({
						title: row.title,
						description: row.description ?? '',
						id: row.id
					}))
				}))
			})
		}
	}

	if (button.name && button.name !== 'quick_reply') {
		return { name: button.name, buttonParamsJson: JSON.stringify(button.params ?? {}) }
	}

	const displayText = button.displayText ?? button.text ?? ''
	return {
		name: 'quick_reply',
		buttonParamsJson: JSON.stringify({
			...(button.params ?? {}),
			display_text: displayText,
			id: button.id ?? displayText
		})
	}
}

/**
 * Reduce una clave a la forma que viaja en el proto (`MessageKey`):
 * solo `remoteJid`/`fromMe`/`id`/`participant`. Los campos locales de
 * `WAMessageKey` (`participantAlt`, `remoteJidAlt`, `addressingMode`, …)
 * no existen en el proto y se pierden al serializar, así que no deben
 * dar la impresión de que viajan: la forma alterna PN/LID del autor
 * tiene que resolverse a un único `participant` antes de enviar.
 */
export const toProtocolMessageKey = (key: WAMessageKey): proto.IMessageKey => ({
	remoteJid: key.remoteJid,
	fromMe: key.fromMe,
	id: key.id,
	participant: key.participant ? jidNormalizedUser(key.participant) : undefined
})

/**
 * Participant canónico del propio autor en un grupo según su
 * `addressing_mode`: en grupos `lid` el autor es el LID y en grupos
 * `pn` es el PN. Sin LID conocido se cae al PN (comportamiento previo).
 */
export const ownGroupParticipant = (addressingMode: string | undefined, meId: string, meLid?: string) =>
	jidNormalizedUser(addressingMode === 'lid' && meLid ? meLid : meId)

/**
 * Reescribe, en el sitio, el `participant` de un MESSAGE_EDIT/REVOKE
 * propio para que use la forma canónica del grupo. Una clave guardada
 * con el PN en un grupo `lid` (o al revés) no coincide con el autor
 * que los receptores conocen y la edición/borrado se descarta en
 * silencio. Los REVOKE de admin sobre mensajes ajenos (`fromMe` falso
 * y participant de otra persona) no se tocan. También normaliza el
 * `contextInfo.participant` de la cita cuando el citado es uno mismo.
 * Devuelve el participant canónico aplicado, o `undefined` si no
 * había nada propio que reescribir.
 */
export const applyGroupAddressingToOwnProtocolMessage = (
	message: proto.IMessage,
	{ addressingMode, meId, meLid }: { addressingMode?: string; meId: string; meLid?: string }
): string | undefined => {
	const protocol = normalizeMessageContent(message)?.protocolMessage
	const type = protocol?.type
	const isEditOrRevoke =
		type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT || type === proto.Message.ProtocolMessage.Type.REVOKE
	if (!protocol?.key || !isEditOrRevoke) {
		return undefined
	}

	const canonical = ownGroupParticipant(addressingMode, meId, meLid)
	const alternate = jidNormalizedUser(canonical === jidNormalizedUser(meId) && meLid ? meLid : meId)
	const isOwn = (jid: string | null | undefined) =>
		!!jid && (areJidsSameUser(jid, canonical) || areJidsSameUser(jid, alternate))

	if (!protocol.key.fromMe && !isOwn(protocol.key.participant)) {
		return undefined
	}

	protocol.key = { ...toProtocolMessageKey(protocol.key as WAMessageKey), participant: canonical }

	const edited = protocol.editedMessage ? normalizeMessageContent(protocol.editedMessage) : undefined
	const editedType = edited ? getContentType(edited) : undefined
	const editedContent = editedType ? edited?.[editedType] : undefined
	if (editedContent && typeof editedContent === 'object' && 'contextInfo' in editedContent) {
		const contextInfo = editedContent.contextInfo as proto.IContextInfo | null | undefined
		if (contextInfo && isOwn(contextInfo.participant)) {
			contextInfo.participant = canonical
		}
	}

	return canonical
}

export const generateWAMessageContent = async (
	message: AnyMessageContent,
	options: MessageContentGenerationOptions
) => {
	let m: WAMessageContent = {}
	if (hasNonNullishProperty(message, 'interactive')) {
		const interactive = message.interactive
		const header = interactive.header ?? {}
		const headerMedia: Record<string, unknown> = {}
		if (header.imageMessage || header.videoMessage || header.documentMessage) {
			if (header.imageMessage) headerMedia.imageMessage = header.imageMessage
			if (header.videoMessage) headerMedia.videoMessage = header.videoMessage
			if (header.documentMessage) headerMedia.documentMessage = header.documentMessage
		} else if (header.image) {
			headerMedia.imageMessage = (await prepareWAMessageMedia({ image: header.image }, options)).imageMessage
		} else if (header.video) {
			headerMedia.videoMessage = (await prepareWAMessageMedia({ video: header.video }, options)).videoMessage
		} else if (header.document) {
			headerMedia.documentMessage = (
				await prepareWAMessageMedia(
					{
						document: header.document,
						mimetype: header.mimetype ?? 'application/octet-stream',
						fileName: header.fileName
					},
					options
				)
			).documentMessage
		}

		const hasMedia = Object.keys(headerMedia).length > 0
		const flow = Array.isArray(interactive.nativeFlow) ? { buttons: interactive.nativeFlow } : interactive.nativeFlow
		const rawButtons = flow?.buttons ?? interactive.buttons ?? []
		const offer = interactive.offer ?? flow?.offer
		let messageParamsJson = flow?.messageParamsJson
		if (offer) {
			let params: Record<string, unknown> = {}
			if (messageParamsJson) {
				try {
					params = JSON.parse(messageParamsJson)
				} catch {
					params = {}
				}
			}

			params.limited_time_offer = buildLimitedTimeOffer(offer)
			messageParamsJson = JSON.stringify(params)
		}

		m.interactiveMessage = WAProto.Message.InteractiveMessage.create({
			...(header.title || header.subtitle || hasMedia
				? {
						header: {
							title: header.title,
							subtitle: header.subtitle,
							hasMediaAttachment: header.hasMediaAttachment ?? hasMedia,
							...headerMedia
						}
					}
				: {}),
			body: { text: typeof interactive.body === 'string' ? interactive.body : (interactive.body?.text ?? '') },
			footer:
				typeof interactive.footer === 'string'
					? { text: interactive.footer }
					: interactive.footer
						? { text: interactive.footer.text }
						: undefined,
			nativeFlowMessage: {
				messageVersion: flow?.messageVersion ?? 1,
				...(messageParamsJson ? { messageParamsJson } : {}),
				buttons: rawButtons.filter(Boolean).map(resolveInteractiveButton)
			}
		})
	} else if (hasNonNullishProperty(message, 'buttons')) {
		const buttons = message.buttons
		if (!Array.isArray(buttons) || buttons.length === 0) {
			throw new Boom('require at least 1 button', { statusCode: 400 })
		}

		if (buttons.length > 3) {
			throw new Boom('WhatsApp allows at most 3 quick-reply buttons', { statusCode: 400 })
		}

		m.interactiveMessage = WAProto.Message.InteractiveMessage.create({
			body: { text: message.text },
			footer: message.footer ? { text: message.footer } : undefined,
			nativeFlowMessage: {
				messageVersion: 1,
				buttons: buttons.map(button => ({
					name: 'quick_reply',
					buttonParamsJson: JSON.stringify({ display_text: button.displayText, id: button.id })
				}))
			}
		})
	} else if (hasNonNullishProperty(message, 'list')) {
		const list = message.list
		if (!list || !Array.isArray(list.sections) || list.sections.length === 0) {
			throw new Boom('require at least 1 list section', { statusCode: 400 })
		}

		for (const section of list.sections) {
			if (!Array.isArray(section.rows) || section.rows.length === 0) {
				throw new Boom('require at least 1 row per list section', { statusCode: 400 })
			}
		}

		m.interactiveMessage = WAProto.Message.InteractiveMessage.create({
			body: { text: message.text },
			footer: message.footer ? { text: message.footer } : undefined,
			nativeFlowMessage: {
				messageVersion: 1,
				buttons: [
					{
						name: 'single_select',
						buttonParamsJson: JSON.stringify({
							title: list.title,
							button_text: list.buttonText,
							sections: list.sections.map(section => ({
								title: section.title,
								rows: section.rows.map(row => ({
									title: row.title,
									description: row.description ?? '',
									id: row.id
								}))
							}))
						})
					}
				]
			}
		})
	} else if (hasNonNullishProperty(message, 'text')) {
		const extContent = { text: message.text } as WATextMessage

		let urlInfo = message.linkPreview
		// Con externalAdReply la tarjeta ES la vista previa: si además se
		// genera el link preview normal (matchedText/title/jpegThumbnail),
		// el WhatsApp normal oculta la tarjeta y solo Business la dibuja.
		const hasExternalAdReply = !!(
			(hasOptionalProperty(message, 'externalAdReply') && message.externalAdReply) ||
			message.contextInfo?.externalAdReply
		)
		if (typeof urlInfo === 'undefined' && !hasExternalAdReply) {
			urlInfo = await generateLinkPreviewIfRequired(message.text, options.getUrlInfo, options.logger)
		}

		// Port de Elaina (bloque `text`): si el proveedor del link preview
		// devolvió la URL de la miniatura original (sin miniatura en alta
		// calidad), se construye aquí con prepareLinkThumbnail. El flag
		// `generateHighQualityLinkPreview` lo desactiva; sin función de
		// subida solo queda la miniatura pequeña. Un fallo de miniatura
		// nunca rompe el envío del texto.
		if (
			urlInfo?.originalThumbnailUrl &&
			!urlInfo.highQualityThumbnail &&
			urlInfo.generateHighQualityLinkPreview !== false
		) {
			try {
				urlInfo = {
					...urlInfo,
					...(await prepareLinkThumbnail({ url: urlInfo.originalThumbnailUrl }, options, {
						thumbnailWidth: urlInfo.thumbnailWidth,
						upload: typeof options.upload === 'function'
					}))
				}
			} catch (error: any) {
				options.logger?.warn(
					{ trace: error?.message },
					'could not build the high-quality link thumbnail, sending the text without it'
				)
			}
		}

		if (urlInfo) {
			extContent.matchedText = urlInfo['matched-text']
			extContent.jpegThumbnail = urlInfo.jpegThumbnail
			extContent.description = urlInfo.description
			extContent.title = urlInfo.title
			extContent.previewType = 0

			const img = urlInfo.highQualityThumbnail
			if (img) {
				extContent.thumbnailDirectPath = img.directPath
				extContent.mediaKey = img.mediaKey
				extContent.mediaKeyTimestamp = img.mediaKeyTimestamp
				extContent.thumbnailWidth = img.width
				extContent.thumbnailHeight = img.height
				extContent.thumbnailSha256 = img.fileSha256
				extContent.thumbnailEncSha256 = img.fileEncSha256
			}
		}

		if (options.backgroundColor) {
			extContent.backgroundArgb = await assertColor(options.backgroundColor)
		}

		if (options.font) {
			extContent.font = options.font
		}

		m.extendedTextMessage = extContent
	} else if (hasNonNullishProperty(message, 'contacts')) {
		const contactLen = message.contacts.contacts.length
		if (!contactLen) {
			throw new Boom('require atleast 1 contact', { statusCode: 400 })
		}

		if (contactLen === 1) {
			m.contactMessage = WAProto.Message.ContactMessage.create(message.contacts.contacts[0])
		} else {
			m.contactsArrayMessage = WAProto.Message.ContactsArrayMessage.create(message.contacts)
		}
	} else if (hasNonNullishProperty(message, 'location')) {
		m.locationMessage = WAProto.Message.LocationMessage.create(message.location)
	} else if (hasNonNullishProperty(message, 'react')) {
		if (!message.react.senderTimestampMs) {
			message.react.senderTimestampMs = Date.now()
		}

		m.reactionMessage = WAProto.Message.ReactionMessage.create(message.react)
	} else if (hasNonNullishProperty(message, 'delete')) {
		m.protocolMessage = {
			key: toProtocolMessageKey(message.delete),
			type: WAProto.Message.ProtocolMessage.Type.REVOKE
		}
	} else if (hasNonNullishProperty(message, 'forward')) {
		m = generateForwardMessageContent(message.forward, message.force)
	} else if (hasNonNullishProperty(message, 'disappearingMessagesInChat')) {
		const exp =
			typeof message.disappearingMessagesInChat === 'boolean'
				? message.disappearingMessagesInChat
					? WA_DEFAULT_EPHEMERAL
					: 0
				: message.disappearingMessagesInChat
		m = prepareDisappearingMessageSettingContent(exp)
	} else if (hasNonNullishProperty(message, 'groupInvite')) {
		m.groupInviteMessage = {}
		m.groupInviteMessage.inviteCode = message.groupInvite.inviteCode
		m.groupInviteMessage.inviteExpiration = message.groupInvite.inviteExpiration
		m.groupInviteMessage.caption = message.groupInvite.text

		m.groupInviteMessage.groupJid = message.groupInvite.jid
		m.groupInviteMessage.groupName = message.groupInvite.subject
		//TODO: use built-in interface and get disappearing mode info etc.
		//TODO: cache / use store!?
		if (options.getProfilePicUrl) {
			const pfpUrl = await options.getProfilePicUrl(message.groupInvite.jid, 'preview')
			if (pfpUrl) {
				const resp = await fetch(pfpUrl, { method: 'GET', dispatcher: options?.options?.dispatcher })
				if (resp.ok) {
					const buf = Buffer.from(await resp.arrayBuffer())
					m.groupInviteMessage.jpegThumbnail = buf
				}
			}
		}
	} else if (hasNonNullishProperty(message, 'stickers')) {
		m.stickerPackMessage = await prepareStickerPackMessage(message, options)
	} else if (hasNonNullishProperty(message, 'pin')) {
		m.pinInChatMessage = {}
		m.messageContextInfo = {}

		m.pinInChatMessage.key = message.pin
		m.pinInChatMessage.type = message.type
		m.pinInChatMessage.senderTimestampMs = Date.now()

		m.messageContextInfo.messageAddOnDurationInSecs = message.type === 1 ? message.time || 86400 : 0
	} else if (hasNonNullishProperty(message, 'buttonReply')) {
		switch (message.type) {
			case 'template':
				m.templateButtonReplyMessage = {
					selectedDisplayText: message.buttonReply.displayText,
					selectedId: message.buttonReply.id,
					selectedIndex: message.buttonReply.index
				}
				break
			case 'plain':
				m.buttonsResponseMessage = {
					selectedButtonId: message.buttonReply.id,
					selectedDisplayText: message.buttonReply.displayText,
					type: proto.Message.ButtonsResponseMessage.Type.DISPLAY_TEXT
				}
				break
		}
	} else if (hasOptionalProperty(message, 'ptv') && message.ptv) {
		const { videoMessage } = await prepareWAMessageMedia({ video: message.video }, options)
		m.ptvMessage = videoMessage
	} else if (hasNonNullishProperty(message, 'product')) {
		m.productMessage = await prepareProductMessage(message, options)
	} else if (hasNonNullishProperty(message, 'listReply')) {
		m.listResponseMessage = { ...message.listReply }
	} else if (hasNonNullishProperty(message, 'event')) {
		m.eventMessage = {}
		const startTime = Math.floor(message.event.startDate.getTime() / 1000)

		if (message.event.call && options.getCallLink) {
			const token = await options.getCallLink(message.event.call, { startTime })
			m.eventMessage.joinLink = (message.event.call === 'audio' ? CALL_AUDIO_PREFIX : CALL_VIDEO_PREFIX) + token
		}

		m.messageContextInfo = {
			// encKey
			messageSecret: message.event.messageSecret || randomBytes(32)
		}

		m.eventMessage.name = message.event.name
		m.eventMessage.description = message.event.description
		m.eventMessage.startTime = startTime
		m.eventMessage.endTime = message.event.endDate ? message.event.endDate.getTime() / 1000 : undefined
		m.eventMessage.isCanceled = message.event.isCancelled ?? false
		m.eventMessage.extraGuestsAllowed = message.event.extraGuestsAllowed
		m.eventMessage.isScheduleCall = message.event.isScheduleCall ?? false
		m.eventMessage.location = message.event.location
	} else if (hasNonNullishProperty(message, 'poll')) {
		message.poll.selectableCount ||= 0
		message.poll.toAnnouncementGroup ||= false

		if (!Array.isArray(message.poll.values)) {
			throw new Boom('Invalid poll values', { statusCode: 400 })
		}

		if (message.poll.selectableCount < 0 || message.poll.selectableCount > message.poll.values.length) {
			throw new Boom(`poll.selectableCount in poll should be >= 0 and <= ${message.poll.values.length}`, {
				statusCode: 400
			})
		}

		m.messageContextInfo = {
			// encKey
			messageSecret: message.poll.messageSecret || randomBytes(32)
		}

		let hasPollOptionImage = false
		const pollOptions: proto.Message.PollCreationMessage.IOption[] = []
		for (const value of message.poll.values) {
			if (typeof value === 'string') {
				pollOptions.push({ optionName: value })
				continue
			}

			if (!value?.name) {
				throw new Boom('Each photo poll option needs a name', { statusCode: 400 })
			}

			if (value.optionHash) {
				hasPollOptionImage = true
				pollOptions.push({ optionName: value.name, optionHash: value.optionHash })
				continue
			}

			if (!value.image) {
				pollOptions.push({ optionName: value.name })
				continue
			}

			const prepared = await prepareWAMessageMedia({ image: value.image }, options)
			hasPollOptionImage = true
			pollOptions.push({
				optionName: value.name,
				optionHash: getPollOptionHash(value.name, prepared.imageMessage?.fileSha256)
			})
		}

		const pollCreationMessage = {
			name: message.poll.name,
			selectableOptionsCount: message.poll.selectableCount,
			options: pollOptions,
			endTime: message.poll.endDate ? message.poll.endDate : undefined,
			hideParticipantName: message.poll.hideVoter ?? false,
			allowAddOption: message.poll.canAddOption ?? false,
			...(hasPollOptionImage ? { pollContentType: proto.Message.PollContentType.IMAGE } : {})
		}

		if (message.poll.toAnnouncementGroup) {
			// poll v2 is for community announcement groups (single select and multiple)
			m.pollCreationMessageV2 = pollCreationMessage
		} else if (message.poll.pollType === 1) {
			// quiz (v5): solo en newsletters, requiere respuesta correcta
			if (!message.poll.correctAnswer) {
				throw new Boom('No "correctAnswer" provided for quiz', { statusCode: 400 })
			}

			m.pollCreationMessageV5 = {
				...pollCreationMessage,
				correctAnswer: { optionName: message.poll.correctAnswer.toString() },
				pollType: 1,
				selectableOptionsCount: 1
			}
		} else {
			if (message.poll.selectableCount === 1) {
				//poll v3 is for single select polls
				m.pollCreationMessageV3 = pollCreationMessage
			} else {
				// poll for multiple choice polls
				m.pollCreationMessage = pollCreationMessage
			}
		}
	} else if (hasNonNullishProperty(message, 'album')) {
		m.albumMessage = {
			expectedImageCount: message.album.expectedImageCount,
			expectedVideoCount: message.album.expectedVideoCount
		}
	} else if (hasNonNullishProperty(message, 'sharePhoneNumber')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER
		}
	} else if (hasNonNullishProperty(message, 'requestPhoneNumber')) {
		m.requestPhoneNumberMessage = {}
	} else if (hasNonNullishProperty(message, 'limitSharing')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
			limitSharing: {
				sharingLimited: message.limitSharing === true,
				trigger: 1,
				limitSharingSettingTimestamp: Date.now(),
				initiatedByMe: true
			}
		}
	} else if (hasNonNullishProperty(message, 'song')) {
		// Port de Elaina (bloque `song`): canción como audio con anuncio
		// externo (portada, título, autor, URL). `mediaType` 1 = imagen.
		const {
			audio,
			artwork,
			title,
			author,
			url,
			largeThumbnail = true,
			thumbnailWidth = 640,
			mediaType = 1,
			...rest
		} = message.song
		if (!audio) {
			throw new Boom('song needs audio', { statusCode: 400 })
		}

		const mimetype = rest.mimetype ?? 'audio/mpeg'
		if (rest.ptt === true && !/opus/i.test(mimetype)) {
			options.logger?.warn(
				{ mimetype },
				'ptt asks for a voice note but this is not opus, and nothing here transcodes it'
			)
		}

		m = await prepareWAMessageMedia({ audio, ...rest, mimetype }, options)
		const thumbnail = artwork ? await songThumbnail(artwork, thumbnailWidth, options.logger) : undefined
		if (m.audioMessage) {
			m.audioMessage.contextInfo = {
				...m.audioMessage.contextInfo,
				externalAdReply: trimEmptyValues({
					title: title || DEFAULT_MESSAGE_TITLE,
					body: author,
					thumbnail,
					mediaType: mediaType,
					renderLargerThumbnail: !!largeThumbnail,
					showAdAttribution: false,
					// Sin mediaUrl: url es la página de la canción (HTML), no una
					// imagen; con mediaType IMAGE el cliente normal descarta la
					// tarjeta si mediaUrl no es media de verdad.
					sourceUrl: url
				})
			}
		}
	} else if (hasNonNullishProperty(message, 'questionMessage')) {
		m.questionMessage = message.questionMessage
	} else if (hasNonNullishProperty(message, 'protocolMessage')) {
		m.protocolMessage = message.protocolMessage
	} else {
		m = await prepareWAMessageMedia(message, options)
	}

	if (hasOptionalProperty(message, 'viewOnce') && !!message.viewOnce) {
		m = { viewOnceMessage: { message: m } }
	}

	if (
		(hasOptionalProperty(message, 'mentions') && message.mentions?.length) ||
		(hasOptionalProperty(message, 'mentionAll') && message.mentionAll)
	) {
		const messageType = Object.keys(m)[0]! as Extract<keyof proto.IMessage, MessageWithContextInfo>
		const key = m[messageType]
		if (key && 'contextInfo' in key) {
			key.contextInfo = key.contextInfo || {}
			if (message.mentions?.length) {
				key.contextInfo.mentionedJid = message.mentions
			}

			if (message.mentionAll) {
				key.contextInfo.nonJidMentions = 1
			}
		} else if (key!) {
			key.contextInfo = {
				mentionedJid: message.mentions,
				nonJidMentions: message.mentionAll ? 1 : 0
			}
		}
	}

	if (hasOptionalProperty(message, 'contextInfo') && !!message.contextInfo) {
		const messageType = Object.keys(m)[0]! as Extract<keyof proto.IMessage, MessageWithContextInfo>
		const key = m[messageType]
		if ('contextInfo' in key! && !!key.contextInfo) {
			key.contextInfo = { ...key.contextInfo, ...message.contextInfo }
		} else if (key!) {
			key.contextInfo = message.contextInfo
		}
	}

	if (hasOptionalProperty(message, 'externalAdReply') && !!message.externalAdReply) {
		const messageType = Object.keys(m)[0]! as Extract<keyof proto.IMessage, MessageWithContextInfo>
		const key = m[messageType]
		if (key) {
			const { jpegThumbnail, ...externalAdReply } = message.externalAdReply
			key.contextInfo = key.contextInfo || {}
			// la forma explícita en contextInfo gana sobre el atajo superior
			key.contextInfo.externalAdReply = key.contextInfo.externalAdReply ?? {
				mediaType: 1,
				...externalAdReply,
				thumbnail: externalAdReply.thumbnail ?? jpegThumbnail
			}
		}
	}

	// La edición se envuelve al final, después de mentions/contextInfo/
	// externalAdReply: ese contextInfo (la cita) pertenece al contenido
	// editado y tiene que viajar dentro de `editedMessage`. Puesto sobre
	// el `protocolMessage` se cae al serializar (no tiene contextInfo en
	// el proto) y el mensaje editado perdía la cita.
	if (hasOptionalProperty(message, 'edit') && !!message.edit) {
		m = {
			protocolMessage: {
				key: toProtocolMessageKey(message.edit),
				editedMessage: m,
				timestampMs: Date.now(),
				type: WAProto.Message.ProtocolMessage.Type.MESSAGE_EDIT
			}
		}
	}

	// NO derivar mediaUrl (ni thumbnailUrl) de sourceUrl, venga la tarjeta
	// por el atajo superior o por contextInfo: sourceUrl es la página
	// (HTML) y con mediaType IMAGE el WhatsApp normal espera una imagen
	// en mediaUrl; al recibir HTML descarta la tarjeta (Business la
	// dibujaba). La forma que se ve en normal lleva solo sourceUrl.
	// mediaUrl solo va si el caller lo pasa explícitamente.

	if (hasOptionalProperty(message, 'albumParentKey') && !!message.albumParentKey) {
		m.messageContextInfo = {
			...m.messageContextInfo,
			messageAssociation: {
				associationType: WAProto.MessageAssociation.AssociationType.MEDIA_ALBUM,
				parentMessageKey: message.albumParentKey
			}
		}
	}

	if (shouldIncludeReportingToken(m)) {
		m.messageContextInfo = m.messageContextInfo || {}
		if (!m.messageContextInfo.messageSecret) {
			m.messageContextInfo.messageSecret = randomBytes(32)
		}
	}

	return WAProto.Message.create(m)
}

export const generateWAMessageFromContent = (
	jid: string,
	message: WAMessageContent,
	options: MessageGenerationOptionsFromContent
) => {
	// set timestamp to now
	// if not specified
	if (!options.timestamp) {
		options.timestamp = new Date()
	}

	const innerMessage = normalizeMessageContent(message)!
	const key = getContentType(innerMessage)! as Exclude<keyof proto.IMessage, 'conversation'>
	const timestamp = unixTimestampSeconds(options.timestamp)
	const { quoted, userJid } = options

	if (quoted && !isJidNewsletter(jid)) {
		const participant = quoted.key.fromMe
			? userJid // TODO: Add support for LIDs
			: quoted.participant || quoted.key.participant || quoted.key.remoteJid

		let quotedMsg = normalizeMessageContent(quoted.message)!
		const msgType = getContentType(quotedMsg)!
		// strip any redundant properties
		quotedMsg = proto.Message.create({ [msgType]: quotedMsg[msgType] })

		const quotedContent = quotedMsg[msgType]
		if (typeof quotedContent === 'object' && quotedContent && 'contextInfo' in quotedContent) {
			delete quotedContent.contextInfo
		}

		// En una edición la cita pertenece al contenido editado: el
		// contextInfo va dentro de `editedMessage`, no sobre el
		// `protocolMessage` (ahí el proto lo descarta al serializar).
		const editedMessage = innerMessage.protocolMessage?.editedMessage
			? normalizeMessageContent(innerMessage.protocolMessage.editedMessage)
			: undefined
		const targetMessage = editedMessage ?? innerMessage
		const targetKey = (editedMessage ? getContentType(editedMessage) : key) as Exclude<
			keyof proto.IMessage,
			'conversation'
		>
		const contextInfo: proto.IContextInfo =
			('contextInfo' in targetMessage[targetKey]! && targetMessage[targetKey]?.contextInfo) || {}
		contextInfo.participant = jidNormalizedUser(participant!)
		contextInfo.stanzaId = quoted.key.id
		contextInfo.quotedMessage = quotedMsg

		// if a participant is quoted, then it must be a group
		// hence, remoteJid of group must also be entered; quoting inside the
		// same chat needs no remoteJid, and the LID/PN alternate form of the
		// quoted chat still counts as the same chat
		const quotedChat = quoted.key.remoteJid
		const isSameChat = [quotedChat, quoted.key.remoteJidAlt].some(
			chat => !!chat && jidNormalizedUser(chat) === jidNormalizedUser(jid)
		)
		if (quotedChat && !isSameChat) {
			contextInfo.remoteJid = quotedChat
		}

		if (contextInfo && targetMessage[targetKey] && typeof targetMessage[targetKey] === 'object') {
			/* @ts-ignore */
			targetMessage[targetKey].contextInfo = contextInfo
		}
	}

	if (
		// if we want to send a disappearing message
		!!options?.ephemeralExpiration &&
		// and it's not a protocol message -- delete, toggle disappear message
		key !== 'protocolMessage' &&
		// already not converted to disappearing message
		key !== 'ephemeralMessage' &&
		// newsletters don't support ephemeral messages
		!isJidNewsletter(jid)
	) {
		/* @ts-ignore */
		innerMessage[key].contextInfo = {
			...((innerMessage[key] as any).contextInfo || {}),
			expiration: options.ephemeralExpiration || WA_DEFAULT_EPHEMERAL
			//ephemeralSettingTimestamp: options.ephemeralOptions.eph_setting_ts?.toString()
		}
	}

	message = WAProto.Message.create(message)

	// Forma real de la clave, igual que en un mensaje recibido
	// (`decodeMessageNode`): en grupo/status el autor va DENTRO de
	// `key.participant`, con la forma alterna PN/LID en
	// `key.participantAlt`. El `participant` de fuera de la clave
	// (`WebMessageInfo.participant`) se mantiene como espejo por
	// compatibilidad con quien ya lo leía de ahí; ambos llevan el
	// mismo valor. Guardar solo `msg.key` ya basta para editar o
	// borrar después. La forma canónica según el `addressing_mode`
	// del grupo la ajusta el relay al enviar (ver messages-send).
	const isGroupOrStatus = isJidGroup(jid) || isJidStatusBroadcast(jid)
	const participant = isGroupOrStatus ? jidNormalizedUser(userJid) : undefined
	const participantAlt =
		isGroupOrStatus && options.userLid && jidNormalizedUser(options.userLid) !== participant
			? jidNormalizedUser(options.userLid)
			: undefined
	const messageJSON = {
		key: {
			remoteJid: jid,
			fromMe: true,
			id: options?.messageId || generateMessageIDV2(),
			participant
		},
		message: message,
		messageTimestamp: timestamp,
		messageStubParameters: [],
		participant,
		status: WAMessageStatus.PENDING
	}
	const fullMessage = WAProto.WebMessageInfo.fromObject(messageJSON) as WAMessage
	if (participantAlt) {
		fullMessage.key.participantAlt = participantAlt
	}

	return fullMessage
}

export const generateWAMessage = async (jid: string, content: AnyMessageContent, options: MessageGenerationOptions) => {
	// ensure msg ID is with every log
	options.logger = options?.logger?.child({ msgId: options.messageId })
	// Pass jid in the options to generateWAMessageContent
	return generateWAMessageFromContent(jid, await generateWAMessageContent(content, { ...options, jid }), options)
}

/** Get the key to access the true type of content */
export const getContentType = (content: proto.IMessage | undefined) => {
	if (content) {
		const keys = Object.keys(content)
		const key = keys.find(k => (k === 'conversation' || k.includes('Message')) && k !== 'senderKeyDistributionMessage')
		return key as keyof typeof content
	}
}

/**
 * Normalizes ephemeral, view once messages to regular message content
 * Eg. image messages in ephemeral messages, in view once messages etc.
 * @param content
 * @returns
 */
export const normalizeMessageContent = (content: WAMessageContent | null | undefined): WAMessageContent | undefined => {
	if (!content) {
		return undefined
	}

	// set max iterations to prevent an infinite loop
	for (let i = 0; i < 5; i++) {
		const inner = getFutureProofMessage(content)
		if (!inner) {
			break
		}

		content = inner.message
	}

	return content!

	function getFutureProofMessage(message: typeof content) {
		return (
			message?.ephemeralMessage ||
			message?.viewOnceMessage ||
			message?.documentWithCaptionMessage ||
			message?.viewOnceMessageV2 ||
			message?.viewOnceMessageV2Extension ||
			message?.editedMessage ||
			message?.associatedChildMessage ||
			message?.groupStatusMessage ||
			message?.groupStatusMessageV2
		)
	}
}

/**
 * Extract the true message content from a message
 * Eg. extracts the inner message from a disappearing message/view once message
 */
export const extractMessageContent = (content: WAMessageContent | undefined | null): WAMessageContent | undefined => {
	const extractFromTemplateMessage = (
		msg: proto.Message.TemplateMessage.IHydratedFourRowTemplate | proto.Message.IButtonsMessage
	) => {
		if (msg.imageMessage) {
			return { imageMessage: msg.imageMessage }
		} else if (msg.documentMessage) {
			return { documentMessage: msg.documentMessage }
		} else if (msg.videoMessage) {
			return { videoMessage: msg.videoMessage }
		} else if (msg.locationMessage) {
			return { locationMessage: msg.locationMessage }
		} else {
			return {
				conversation:
					'contentText' in msg ? msg.contentText : 'hydratedContentText' in msg ? msg.hydratedContentText : ''
			}
		}
	}

	content = normalizeMessageContent(content)

	if (content?.buttonsMessage) {
		return extractFromTemplateMessage(content.buttonsMessage)
	}

	if (content?.templateMessage?.hydratedFourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedFourRowTemplate)
	}

	if (content?.templateMessage?.hydratedTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedTemplate)
	}

	if (content?.templateMessage?.fourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.fourRowTemplate)
	}

	return content
}

/**
 * Returns the device predicted by message ID
 */
export const getDevice = (id: string) =>
	/^3A.{18}$/.test(id)
		? 'ios'
		: /^3E.{20}$/.test(id)
			? 'web'
			: /^(.{21}|.{32})$/.test(id)
				? 'android'
				: /^(3F|.{18}$)/.test(id)
					? 'desktop'
					: 'unknown'

/** Upserts a receipt in the message */
export const updateMessageWithReceipt = (msg: Pick<WAMessage, 'userReceipt'>, receipt: MessageUserReceipt) => {
	msg.userReceipt = msg.userReceipt || []
	const recp = msg.userReceipt.find(m => m.userJid === receipt.userJid)
	if (recp) {
		Object.assign(recp, receipt)
	} else {
		msg.userReceipt.push(receipt)
	}
}

/** Update the message with a new reaction */
export const updateMessageWithReaction = (msg: Pick<WAMessage, 'reactions'>, reaction: proto.IReaction) => {
	const authorID = getKeyAuthor(reaction.key)

	const reactions = (msg.reactions || []).filter(r => getKeyAuthor(r.key) !== authorID)
	reaction.text = reaction.text || ''
	reactions.push(reaction)
	msg.reactions = reactions
}

/** Update the message with a new poll update */
export const updateMessageWithPollUpdate = (msg: Pick<WAMessage, 'pollUpdates'>, update: proto.IPollUpdate) => {
	const authorID = getKeyAuthor(update.pollUpdateMessageKey)

	const reactions = (msg.pollUpdates || []).filter(r => getKeyAuthor(r.pollUpdateMessageKey) !== authorID)
	if (update.vote?.selectedOptions?.length) {
		reactions.push(update)
	}

	msg.pollUpdates = reactions
}

/** Update the message with a new event response */
export const updateMessageWithEventResponse = (
	msg: Pick<WAMessage, 'eventResponses'>,
	update: proto.IEventResponse
) => {
	const authorID = getKeyAuthor(update.eventResponseMessageKey)

	const responses = (msg.eventResponses || []).filter(r => getKeyAuthor(r.eventResponseMessageKey) !== authorID)
	responses.push(update)

	msg.eventResponses = responses
}

type VoteAggregation = {
	name: string
	voters: string[]
}

/**
 * Aggregates all poll updates in a poll.
 * @param msg the poll creation message
 * @param meId your jid
 * @returns A list of options & their voters
 */
export function getAggregateVotesInPollMessage(
	{ message, pollUpdates }: Pick<WAMessage, 'pollUpdates' | 'message'>,
	meId?: string
) {
	const opts =
		message?.pollCreationMessage?.options ||
		message?.pollCreationMessageV2?.options ||
		message?.pollCreationMessageV3?.options ||
		message?.pollCreationMessageV5?.options ||
		[]
	const voteHashMap = opts.reduce(
		(acc, opt) => {
			const hash = sha256(Buffer.from(opt.optionName || '')).toString()
			acc[hash] = {
				name: opt.optionName || '',
				voters: []
			}
			return acc
		},
		{} as { [_: string]: VoteAggregation }
	)

	for (const update of pollUpdates || []) {
		const { vote } = update
		if (!vote) {
			continue
		}

		for (const option of vote.selectedOptions || []) {
			const hash = option.toString()
			let data = voteHashMap[hash]
			if (!data) {
				voteHashMap[hash] = {
					name: 'Unknown',
					voters: []
				}
				data = voteHashMap[hash]
			}

			voteHashMap[hash]!.voters.push(getKeyAuthor(update.pollUpdateMessageKey, meId))
		}
	}

	return Object.values(voteHashMap)
}

type ResponseAggregation = {
	response: string
	responders: string[]
}

/**
 * Aggregates all event responses in an event message.
 * @param msg the event creation message
 * @param meId your jid
 * @returns A list of response types & their responders
 */
export function getAggregateResponsesInEventMessage(
	{ eventResponses }: Pick<WAMessage, 'eventResponses'>,
	meId?: string
) {
	const responseTypes = ['GOING', 'NOT_GOING', 'MAYBE']
	const responseMap: { [_: string]: ResponseAggregation } = {}

	for (const type of responseTypes) {
		responseMap[type] = {
			response: type,
			responders: []
		}
	}

	for (const update of eventResponses || []) {
		const responseType = (update as any).eventResponse || 'UNKNOWN'
		if (responseType !== 'UNKNOWN' && responseMap[responseType]) {
			responseMap[responseType].responders.push(getKeyAuthor(update.eventResponseMessageKey, meId))
		}
	}

	return Object.values(responseMap)
}

/** Given a list of message keys, aggregates them by chat & sender. Useful for sending read receipts in bulk */
export const aggregateMessageKeysNotFromMe = (keys: WAMessageKey[]) => {
	const keyMap: { [id: string]: { jid: string; participant: string | undefined; messageIds: string[] } } = {}
	for (const { remoteJid, id, participant, fromMe } of keys) {
		if (!fromMe) {
			const uqKey = `${remoteJid}:${participant || ''}`
			if (!keyMap[uqKey]) {
				keyMap[uqKey] = {
					jid: remoteJid!,
					participant: participant!,
					messageIds: []
				}
			}

			keyMap[uqKey].messageIds.push(id!)
		}
	}

	return Object.values(keyMap)
}

type DownloadMediaMessageContext = {
	reuploadRequest: (msg: WAMessage) => Promise<WAMessage>
	logger: ILogger
}

const REUPLOAD_REQUIRED_STATUS = [410, 404]

/**
 * Downloads the given message. Throws an error if it's not a media message
 */
export const downloadMediaMessage = async <Type extends 'buffer' | 'stream'>(
	message: WAMessage,
	type: Type,
	options: MediaDownloadOptions,
	ctx?: DownloadMediaMessageContext
) => {
	const result = await downloadMsg().catch(async error => {
		if (
			ctx &&
			typeof error?.status === 'number' && // treat errors with status as HTTP failures requiring reupload
			REUPLOAD_REQUIRED_STATUS.includes(error.status as number)
		) {
			ctx.logger.info({ key: message.key }, 'sending reupload media request...')
			// request reupload
			message = await ctx.reuploadRequest(message)
			const result = await downloadMsg()
			return result
		}

		throw error
	})

	return result as Type extends 'buffer' ? Buffer : Transform

	async function downloadMsg() {
		const mContent = extractMessageContent(message.message)
		if (!mContent) {
			throw new Boom('No message present', { statusCode: 400, data: message })
		}

		const contentType = getContentType(mContent)
		let mediaType = contentType?.replace('Message', '') as MediaType
		const media = mContent[contentType!]

		if (!media || typeof media !== 'object' || (!('url' in media) && !('thumbnailDirectPath' in media))) {
			throw new Boom(`"${contentType}" message is not a media message`)
		}

		let download: DownloadableMessage
		if ('thumbnailDirectPath' in media && !('url' in media)) {
			download = {
				directPath: media.thumbnailDirectPath,
				mediaKey: media.mediaKey
			}
			mediaType = 'thumbnail-link'
		} else {
			download = media
		}

		const stream = await downloadContentFromMessage(download, mediaType, options)
		if (type === 'buffer') {
			const bufferArray: Buffer[] = []
			for await (const chunk of stream) {
				bufferArray.push(chunk)
			}

			return Buffer.concat(bufferArray)
		}

		return stream
	}
}

/** Checks whether the given message is a media message; if it is returns the inner content */
export const assertMediaContent = (content: proto.IMessage | null | undefined) => {
	content = extractMessageContent(content)
	const mediaContent =
		content?.documentMessage ||
		content?.imageMessage ||
		content?.videoMessage ||
		content?.audioMessage ||
		content?.stickerMessage
	if (!mediaContent) {
		throw new Boom('given message is not a media message', { statusCode: 400, data: content })
	}

	return mediaContent
}
