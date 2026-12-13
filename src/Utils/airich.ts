/**
 * Do not remove this watermark.
 *
 * NIXCODE - Advanced WhatsApp Interactive Message Builder
 * Built for creating buttons, carousels, native flows,
 * and AI rich response payloads using Baileys with
 * fluent chaining, flexible payload customization,
 * and scalable architecture for modern bot development.
 *
 * Runtime:
 * - Baileys: @rexxhayanasi/elaina-baileys
 *
 * Created by Nixel
 * Contributors: ~ Ahmad tumbuh kembang
 *
 * WhatsApp: wa.me/6285188349341
 * Channel: https://whatsapp.com/channel/0029VbCV1ck8fewpdNb2TY2k
 *
 * Copyright (c) 2026 Nixel
 *
 * Permission is granted to use and modify this library
 * for personal or commercial projects.
 *
 * Reuploading, reselling, relicensing, or redistributing
 * this library as a standalone product is prohibited.
 *
 * Do not claim this project as your own original work.
 */

/**
 * src/Utils/airich.ts
 *
 * TypeScript port of the AIRich part of Elaina's MessageBuilder (v4.7):
 * `src/MessageBuilder/index.js` (only AIRichBaseBuilder, AIRich, Toolkit, the
 * AIRich errors, extractIE and waitAllPromises). The AIRich/HTML-app part
 * of `src/MessageBuilder/extras.js` lives in ./airich-sections.ts.
 *
 * NOT ported here, on purpose:
 * - Button / ButtonV2 / Carousel: they already live in ./builders.ts.
 * - A2UI / Bloks: a2ui*, sendA2UI, sendA2UIBloks, sendBloksWidget,
 *   bloksSection / bloksWidget, decodeBloksWidget and the Bloks/A2UI
 *   branches of readRichMessage. (AIRichMessage.nativeFlowSection and the
 *   `nativeFlow` option of sendAIRichMessage depended on bloksSection, so
 *   they are omitted too; passing `nativeFlow` throws a clear error.)
 * - VerticalAlbum / GridImage / VideoGrid: not part of this port.
 * - The metaai.js section constructors (actionGroupSection,
 *   actionGroupButton, quizSection, quizQuestion, addonActionSection,
 *   quotaUpsellSection, quotaUpsellButton, actionListSection,
 *   calendarWidgetSection, ...) live in ./metaai.ts (ported in parallel)
 *   and are consumed here only through AIRich.addSection().
 *
 * Behaviour change vs the original (deliberate, see the task):
 * - The original sent AIRich messages by default as a forward of Meta AI:
 *   `botJid` defaulted to `DEFAULT_BOT_JID = '867051314767696@bot'`
 *   (Meta AI's JID), with `forwarded: true` and `forwardWrapper: true`.
 *   In this port the defaults are `botJid: undefined`, `forwarded: false`
 *   and `forwardWrapper: false`, so the message is sent as the bot itself.
 *   Pass `forwarded: true` and an explicit `botJid` to get the old
 *   behaviour. `DEFAULT_BOT_JID` is kept (documented as Meta AI's JID)
 *   but is no longer used by default.
 * - The verification signature is a PLACEHOLDER marker, not a real Meta
 *   signature: `AIRich.PLACEHOLDER_MARKER` is the bytes of
 *   `NIXEL.MessageBuilderV4.7`. `verification: 'auto'` (default) omits
 *   the proof; only `verification: 'placeholder'` fabricates one, and
 *   `send()` warns through the socket logger when that happens, exactly
 *   like the original. Never present it as a real Meta signature.
 */

import * as crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PassThrough, Readable } from 'node:stream'
import type { MessageGenerationOptions, WAMessageContent } from '../Types'
import { isParsableCertificateChain, verifyBotSignature } from './bot-signature.js'
import { generateMessageIDV2 } from './generics.js'
import { generateWAMessageFromContent, prepareWAMessageMedia } from './messages.js'

// verifyBotSignature is not used by AIRich itself; it is re-exported here
// so consumers of this module (and ./metaai.ts) have a single entry point
// for the bot-signature helpers alongside isParsableCertificateChain.
export { verifyBotSignature }

// TODO: tipar con WASocket — el cliente/socket se tipa como `any` para que
// compile mientras se integra con el tipo WASocket del repo.
type SocketClient = any

/** Datos libres que acepta un builder (el contenido del mensaje en curso). */
export type AIRichData = Record<string, any>

/** Una sección ya construida (layout de AIRich.newLayout o de extras/metaai). */
export type AIRichSection = Record<string, any>

/** Un submensaje dinámico (tipos 1–9, ver AI_RICH_SUBMESSAGE_*). */
export type AIRichSubmessage = Record<string, any>

export interface AIRichBuildOptions extends Record<string, any> {
	bypassDownload?: boolean
	forwarded?: boolean
	forwardWrapper?: boolean
	notification?: boolean
	includesUnifiedResponse?: boolean
	includesSubmessages?: boolean
	botJid?: string
	forwardingScore?: number
	botEntryPointOrigin?: number
	messageSharing?: boolean
	disclaimerText?: string
	verification?: 'auto' | 'placeholder' | 'omit'
	quoted?: any
	quotedParticipant?: string
	messageId?: string
}

export interface AIRichSendOptions extends AIRichBuildOptions {
	additionalNodes?: any[]
}

export interface ContentIdOptions {
	id?: string
	replace?: string | [string, number]
	insertAt?: string | [string, number]
}

export const VERSION = '4.7'
export const MESSAGE_BUILDER_VERSION = VERSION

const clone = <T>(value: T): T => {
	const sc = (globalThis as any).structuredClone
	if (typeof sc === 'function') {
		return sc(value)
	}

	return JSON.parse(JSON.stringify(value))
}

/**
 * Primitivas GenAI que cargan media descargable. Con `bypassDownload`, la
 * primera stanza de una tarjeta con alguna de estas va solo con los
 * submessages (sin `unifiedResponse`) y el contenido completo llega en el
 * edit posterior: así el cliente no intenta descargar la media de una
 * unifiedResponse que aún va a ser reemplazada.
 */
// Conjunto exacto de Elaina 1.5.0 (RICH_MEDIA_TYPENAMES en
// src/MessageBuilder/index.js, verificado contra la fuente pública
// 2026-12-13): solo estas cuatro primitivas disparan el strip.
export const AI_RICH_MEDIA_PRIMITIVES = Object.freeze([
	'GenAIFilePrimitive',
	'GenAIImaginePrimitive',
	'GenAIImagePrimitive',
	'GenAIReelPrimitive'
])

const AI_RICH_MEDIA_PRIMITIVE_SET = new Set<string>(AI_RICH_MEDIA_PRIMITIVES)

/** Busca en profundidad una primitiva media GenAI (`__typename`) en secciones ya construidas. */
export const hasAIRichMediaPrimitive = (value: unknown, seen = new WeakSet<object>()): boolean => {
	if (!value || typeof value !== 'object' || seen.has(value)) {
		return false
	}

	seen.add(value)
	if (Array.isArray(value)) {
		return value.some(item => hasAIRichMediaPrimitive(item, seen))
	}

	const record = value as Record<string, unknown>
	if (typeof record.__typename === 'string' && AI_RICH_MEDIA_PRIMITIVE_SET.has(record.__typename)) {
		return true
	}

	return Object.values(record).some(item => hasAIRichMediaPrimitive(item, seen))
}

const richResponseOf = (message: any): any =>
	message?.botForwardedMessage?.message?.richResponseMessage ??
	message?.botForwardedMessage?.richResponseMessage ??
	message?.richResponseMessage

/** ¿El mensaje construido lleva primitivas media en su unifiedResponse? */
const builtMessageHasMediaPrimitive = (message: any): boolean => {
	const data = richResponseOf(message)?.unifiedResponse?.data
	if (!data) {
		return false
	}

	const text = Buffer.isBuffer(data) || data instanceof Uint8Array ? Buffer.from(data).toString('utf8') : String(data)
	for (const candidate of [text, Buffer.from(text, 'base64').toString('utf8')]) {
		try {
			if (hasAIRichMediaPrimitive(JSON.parse(candidate))) {
				return true
			}
		} catch {
			// no es JSON en esta forma; probar la siguiente
		}
	}

	return false
}

/**
 * Copia del mensaje sin `unifiedResponse` (solo submessages), para la
 * primera stanza GenAI con media. No muta el mensaje completo, que es el
 * que viaja después en el edit.
 */
export const stripAIRichUnifiedResponse = (message: any): any => {
	// Como withoutUnifiedResponse de Elaina: quita unifiedResponse de todas
	// las ubicaciones posibles sin mutar el mensaje completo.
	const strip = (rich: any) => {
		if (!rich?.unifiedResponse) {
			return rich
		}

		const copy = { ...rich }
		delete copy.unifiedResponse
		return copy
	}

	const clone = { ...message }
	if (clone.botForwardedMessage && typeof clone.botForwardedMessage === 'object') {
		clone.botForwardedMessage = { ...clone.botForwardedMessage }
		if (clone.botForwardedMessage.message && typeof clone.botForwardedMessage.message === 'object') {
			clone.botForwardedMessage.message = {
				...clone.botForwardedMessage.message,
				richResponseMessage: strip(clone.botForwardedMessage.message.richResponseMessage)
			}
		}

		if (clone.botForwardedMessage.richResponseMessage) {
			clone.botForwardedMessage.richResponseMessage = strip(clone.botForwardedMessage.richResponseMessage)
		}
	}

	if (clone.richResponseMessage) {
		clone.richResponseMessage = strip(clone.richResponseMessage)
	}

	return clone
}

export interface ExtractIEOptions {
	extract?: boolean
	hyperlink?: boolean
	citation?: boolean
	latex?: boolean
	deeplink?: boolean
}

export interface ExtractIEResult {
	text: string
	ie: any[]
	inline_entities: any[]
}

export function extractIE(
	text: string,
	{ extract = true, hyperlink = true, citation = true, latex = true, deeplink = true }: ExtractIEOptions = {}
): ExtractIEResult {
	if (!extract) {
		return {
			text,
			ie: [],
			inline_entities: []
		}
	}

	const createIE = (type: string, ie: any): any => {
		if (type === 'hyperlink') {
			return {
				key: ie.key,
				metadata: {
					display_name: ie.text,
					is_trusted: ie.is_trusted,
					url: ie.url,
					__typename: 'GenAIInlineLinkItem'
				}
			}
		}

		if (type === 'deeplink') {
			return {
				key: ie.key,
				metadata: {
					deeplink_url: ie.url,
					text: ie.text,
					__typename: 'GenAIDeeplinkItem'
				}
			}
		}

		if (type === 'citation') {
			return {
				key: ie.key,
				metadata: {
					reference_id: ie.reference_id,
					reference_url: ie.url,
					reference_title: ie.url,
					reference_display_name: ie.url,
					sources: [],
					__typename: 'GenAISearchCitationItem'
				}
			}
		}

		if (type === 'latex') {
			return {
				key: ie.key,
				metadata: {
					latex_expression: ie.text,
					latex_image: {
						url: ie.url,
						width: Number(ie.width) || 100,
						height: Number(ie.height) || 100
					},
					font_height: Number(ie.font_height) || 83.333333333333,
					padding: Number(ie.padding) || 15,
					__typename: 'GenAILatexItem'
				}
			}
		}
	}

	const ie: any[] = []
	const inline_entities: any[] = []
	let result = ''
	let last = 0
	let citation_index = 1
	let hyperlink_index = 0
	let latex_index = 0
	let deeplink_index = 0
	const stack: number[] = []

	for (let i = 0; i < text.length; i++) {
		if (text[i] === '[' && text[i - 1] !== '\\') {
			stack.push(i)
		} else if (text[i] === ']' && (text[i + 1] === '(' || text[i + 1] === '<')) {
			const start = stack.pop()

			if (start === null || start === undefined) {
				continue
			}

			const open = text[i + 1]
			const close = open === '(' ? ')' : '>'
			const type = open === '(' ? 'link' : 'latex'
			let end = i + 2
			let depth = 1

			while (end < text.length && depth) {
				if (text[end] === open && text[end - 1] !== '\\') {
					depth++
				} else if (text[end] === close && text[end - 1] !== '\\') {
					depth--
				}

				end++
			}

			if (depth) {
				continue
			}

			const raw = text.slice(start + 1, i).trim()
			let url = text.slice(i + 2, end - 1).trim()

			let key: string | undefined
			let tag: string | undefined
			let data: any

			if (type === 'latex') {
				if (!latex) {
					continue
				}

				const [txt = '', width = null, height = null, font_height = null, padding = null] = raw.split('|')

				key = `\u004E\u0049\u0058\u0045\u004C_LATEX_${latex_index++}`
				tag = `{{${key}}}${txt || 'image'}{{/${key}}}`

				data = {
					type: 'latex',
					ie: {
						key,
						text: txt,
						url,
						width,
						height,
						font_height,
						padding
					}
				}
			} else if (raw) {
				const isDeeplink = url.startsWith('>')

				if (isDeeplink) {
					url = url.slice(1)
				}

				if (isDeeplink ? !deeplink : !hyperlink) {
					continue
				}

				if (isDeeplink) {
					key = `\u004E\u0049\u0058\u0045\u004C_DEEPLINK_${deeplink_index++}`
					tag = `{{${key}}}${url}{{/${key}}}`

					data = {
						type: 'deeplink',
						ie: {
							key,
							text: raw,
							url
						}
					}
				} else {
					const trusted = !url.startsWith('!')

					if (!trusted) {
						url = url.slice(1)
					}

					key = `\u004E\u0049\u0058\u0045\u004C_HYPERLINK_${hyperlink_index++}`
					tag = `{{${key}}}${url}{{/${key}}}`

					data = {
						type: 'hyperlink',
						ie: {
							key,
							text: raw,
							url,
							is_trusted: trusted
						}
					}
				}
			} else {
				if (!citation) {
					continue
				}

				key = `\u004E\u0049\u0058\u0045\u004C_CITATION_${citation_index - 1}`
				tag = `{{${key}}}${url}{{/${key}}}`

				data = {
					type: 'citation',
					ie: {
						reference_id: citation_index++,
						key,
						text: '',
						url
					}
				}
			}

			result += text.slice(last, start) + tag
			last = end

			ie.push(data)

			const entity = createIE(data.type, data.ie)

			if (entity) {
				inline_entities.push(entity)
			}

			i = end - 1
		}
	}

	result += text.slice(last)

	return {
		text: result,
		ie,
		inline_entities
	}
}

export async function waitAllPromises(input: any): Promise<any> {
	const isPromise = (v: any): boolean => v && typeof v.then === 'function'
	const isObject = (v: any): boolean => v && typeof v === 'object'

	const deep = async (v: any): Promise<any> => {
		if (isPromise(v)) {
			return deep(await v)
		}

		if (Array.isArray(v)) {
			return Promise.all(v.map(deep))
		}

		if (isObject(v)) {
			const entries = await Promise.all(Object.entries(v).map(async ([k, val]) => [k, await deep(val)]))
			return Object.fromEntries(entries)
		}

		return v
	}

	return deep(await input)
}

export class AIRichError extends Error {
	code?: string
	constructor(message: string, code?: string, meta: Record<string, any> = {}) {
		super(message)
		this.name = 'AIRichError'
		this.code = code
		Object.assign(this, meta)
	}
}

export class ItemNotFoundError extends AIRichError {
	constructor(id: string, availableIds: string[] = []) {
		super(
			`Item id "${id}" not found${availableIds.length ? ` (available: ${availableIds.join(', ')})` : ' (no items have an id yet)'}`,
			'ITEM_NOT_FOUND',
			{ id, availableIds }
		)
		this.name = 'ItemNotFoundError'
	}
}

export class DuplicateIdError extends AIRichError {
	constructor(id: string) {
		super(`Item id "${id}" already exists`, 'DUPLICATE_ID', { id })
		this.name = 'DuplicateIdError'
	}
}

export class InvalidTargetError extends AIRichError {
	constructor(message: string, meta: Record<string, any> = {}) {
		super(message, 'INVALID_TARGET', meta)
		this.name = 'InvalidTargetError'
	}
}

export class ContentValidationError extends AIRichError {
	constructor(message: string, meta: Record<string, any> = {}) {
		super(message, 'CONTENT_VALIDATION', meta)
		this.name = 'ContentValidationError'
	}
}

// ─── Optional media helpers (sharp / ffmpeg) ─────────────────────────────────
// Elaina loaded them from ../Utils/optional-media.js. Baileys2027 has no such
// module, so they are resolved here with a dynamic import and return null
// when the package is not installed. Callers fail with a clear error
// instead of silently producing empty output.
async function loadSharp(): Promise<any | null> {
	try {
		//@ts-ignore - optional dependency, may not be installed
		const mod: any = await import('sharp')
		return mod?.default ?? mod
	} catch {
		return null
	}
}

async function loadFfmpeg(): Promise<any | null> {
	try {
		//@ts-ignore - optional dependency, may not be installed
		const mod: any = await import('fluent-ffmpeg')
		return mod?.default ?? mod
	} catch {
		return null
	}
}

export class Toolkit {
	constructor() {}

	static extractIE(
		text: string,
		{ extract = true, hyperlink = true, citation = true, latex = true, deeplink = true }: ExtractIEOptions = {}
	): ExtractIEResult {
		return extractIE(text, { extract, hyperlink, citation, latex, deeplink })
	}

	static async resize(buffer: Buffer, x: number, y: number, fit = 'cover'): Promise<Buffer> {
		if (!Buffer.isBuffer(buffer) || !buffer.length) {
			throw new Error(
				'resize needs image bytes, got ' +
					(Buffer.isBuffer(buffer) ? 'an empty buffer' : typeof buffer) +
					': the source could not be read, check the url or file path'
			)
		}

		const sharp = await loadSharp()
		if (!sharp) {
			throw new Error(
				'Toolkit.resize needs the optional "sharp" package, which is not installed; install sharp or avoid resize'
			)
		}

		return await sharp(buffer)
			.resize(x, y, {
				fit,
				position: 'center',
				background: { r: 0, g: 0, b: 0, alpha: 0 }
			})
			.png()
			.toBuffer()
	}

	static async waitAllPromises(input: any): Promise<any> {
		return await waitAllPromises(input)
	}

	static async fetchBuffer(url: any, options: any = {}, { silent = true }: { silent?: boolean } = {}): Promise<Buffer> {
		try {
			if (Buffer.isBuffer(url)) {
				return url
			}

			if (typeof url === 'string' && !/^(https?|data):/.test(url)) {
				return await readFile(url)
			}

			const response = await fetch(url, options)
			if (!response.ok) {
				throw Error(`HTTP ${response.status}`)
			}

			return Buffer.from(await response.arrayBuffer())
		} catch (error) {
			if (silent) {
				return Buffer.alloc(0)
			}

			throw error
		}
	}

	static async toUrl(_client: SocketClient, path: any, mediaType = 'document'): Promise<any> {
		if (!path) {
			throw new Error('Url or buffer needed')
		}

		const media: any = await prepareWAMessageMedia(
			{
				[mediaType]: Buffer.isBuffer(path) ? path : { url: path }
			} as any,
			{
				upload: _client.waUploadToServer,
				jid: '@newsletter'
			}
		)

		return (Object.values(media)[0] as { url?: string })?.url
	}

	static async resolveMedia(
		_client: SocketClient,
		media: any,
		mediaType = 'image',
		{ resolveUrl = false, resolveWAUrl = false, result = 'url', resize = false, width = 300, height = 300 }: any = {}
	): Promise<any> {
		const isUrl = (str: any): boolean => /^https?:\/\/.+/i.test(str)

		const isWAUrl = (str: any): boolean => /^https?:\/\/[^/]*\.whatsapp\.net\//i.test(str)

		if (Array.isArray(media)) {
			return Promise.all(
				media.map(item =>
					Toolkit.resolveMedia(_client, item, mediaType, {
						resolveUrl,
						resolveWAUrl,
						result,
						resize,
						width,
						height
					})
				)
			)
		}

		const originalIsBuffer = Buffer.isBuffer(media)

		if (typeof media === 'string' && isUrl(media)) {
			if (isWAUrl(media)) {
				if (resolveWAUrl) {
					media = await Toolkit.fetchBuffer(media, {}, { silent: true })
				} else if (!resolveUrl) {
					if (result === 'url') {
						return media
					}

					media = await Toolkit.fetchBuffer(media, {}, { silent: true })
				}
			} else {
				if (!resolveUrl) {
					if (result === 'url') {
						return media
					}

					media = await Toolkit.fetchBuffer(media, {}, { silent: true })
				} else {
					media = await Toolkit.fetchBuffer(media, {}, { silent: true })
				}
			}
		}

		if (typeof media === 'string' && !isUrl(media)) {
			media = Buffer.from(media, 'base64')
		}

		if (!Buffer.isBuffer(media) || !media.length) {
			return
		}

		if (resize && Buffer.isBuffer(media)) {
			media = await Toolkit.resize(media, width, height)
		}

		if (result === 'buffer') {
			return media
		}

		if (result === 'base64') {
			return media.toString('base64')
		}

		if (originalIsBuffer) {
			return Toolkit.toUrl(_client, media, mediaType)
		}

		return Toolkit.toUrl(_client, media, mediaType)
	}

	static getMp4Duration(buffer: Buffer, { silent = true }: { silent?: boolean } = {}): number {
		try {
			if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
				if (silent) {
					return 0
				}

				throw new Error('Invalid buffer')
			}

			let offset = 0

			while (offset < buffer.length - 8) {
				const size = buffer.readUInt32BE(offset)

				if (size < 8 || offset + size > buffer.length) {
					if (silent) {
						return 0
					}

					throw new Error('Invalid atom size')
				}

				const type = buffer.toString('ascii', offset + 4, offset + 8)

				if (type === 'moov') {
					const duration = Toolkit.scanMoovForDuration(buffer, offset + 8, offset + size, silent)

					if (duration !== null) {
						return duration
					}
				}

				offset += size
			}

			if (silent) {
				return 0
			}

			throw new Error('No mvhd found!')
		} catch (err) {
			if (silent) {
				return 0
			}

			throw err
		}
	}

	static scanMoovForDuration(buffer: Buffer, moovOffset: number, moovEnd: number, silent: boolean): number | null {
		let offset = moovOffset

		while (offset < moovEnd - 8) {
			const childSize = buffer.readUInt32BE(offset)

			if (childSize < 8 || offset + childSize > moovEnd) {
				if (silent) {
					return 0
				}

				throw new Error('Invalid child atom size')
			}

			const childType = buffer.toString('ascii', offset + 4, offset + 8)

			if (childType === 'mvhd') {
				const duration = Toolkit.readMvhdDuration(buffer, offset, silent)

				if (duration !== null) {
					return duration
				}
			}

			offset += childSize
		}

		return null
	}

	static readMvhdDuration(buffer: Buffer, offset: number, silent: boolean): number | null {
		const version = buffer.readUInt8(offset + 8)

		if (version === 0) {
			const timescale = buffer.readUInt32BE(offset + 20)
			const duration = buffer.readUInt32BE(offset + 24)

			if (!timescale) {
				if (silent) {
					return 0
				}

				throw new Error('Invalid timescale')
			}

			return duration / timescale
		}

		if (version === 1) {
			const timescale = buffer.readUInt32BE(offset + 32)
			const duration = Number(buffer.readBigUInt64BE(offset + 36))

			if (!timescale) {
				if (silent) {
					return 0
				}

				throw new Error('Invalid timescale')
			}

			return duration / timescale
		}

		return null
	}

	static getMp4Preview(
		videoBuffer: Buffer,
		{ time, result = 'buffer', resize = true, width = 300, height = 300, silent = true }: any = {}
	): Promise<any> {
		return new Promise((resolve, reject) => {
			const fail = (err: any): any => {
				if (silent) {
					return resolve(result === 'base64' ? '' : Buffer.alloc(0))
				}

				return reject(err)
			}

			try {
				if (!Buffer.isBuffer(videoBuffer) || !videoBuffer.length) {
					return fail(new Error('videoBuffer tidak valid atau kosong'))
				}

				const inputStream = new Readable({ read() {} })
				inputStream.push(videoBuffer)
				inputStream.push(null)

				const outputStream = new PassThrough()
				const chunks: any[] = []

				outputStream.on('data', chunk => chunks.push(chunk))

				outputStream.on('end', async () => {
					try {
						let output: Buffer = Buffer.concat(chunks)

						if (!output.length) {
							return fail(new Error('Output kosong — cek format atau timestamp video'))
						}

						if (resize) {
							output = await Toolkit.resize(output, width, height)
						}

						return resolve(result === 'base64' ? output.toString('base64') : output)
					} catch (err) {
						return fail(err)
					}
				})

				outputStream.on('error', fail)

				time = time ?? Math.min(Toolkit.getMp4Duration(videoBuffer) * 0.2, 10)

				loadFfmpeg()
					.then(ffmpeg => {
						if (!ffmpeg) {
							return fail(
								new Error(
									'Toolkit.getMp4Preview needs the optional "fluent-ffmpeg" package (and an ffmpeg binary), which is not installed'
								)
							)
						}

						ffmpeg(inputStream)
							.outputOptions([`-ss ${time}`, '-vframes 1', '-vcodec png', '-f image2pipe'])
							.on('error', (err: any) => fail(new Error(`ffmpeg error: ${err.message}`)))
							.pipe(outputStream, { end: true })
					})
					.catch(fail)
			} catch (err) {
				return fail(err)
			}
		})
	}

	static stringifyEscaped(obj: any): string {
		return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
	}
}

export class AIRichBaseBuilder {
	protected _title = ''
	protected _subtitle = ''
	protected _body = ''
	protected _footer = ''
	protected _contextInfo: Record<string, any> = {}
	protected _extraPayload: Record<string, any> = {}

	constructor() {}

	setTitle(title: string): this {
		if (typeof title !== 'string') {
			throw new TypeError('Title must be a string')
		}

		this._title = title
		return this
	}

	setSubtitle(subtitle: string): this {
		if (typeof subtitle !== 'string') {
			throw new TypeError('Subtitle must be a string')
		}

		this._subtitle = subtitle
		return this
	}

	setBody(body: string): this {
		if (typeof body !== 'string') {
			throw new TypeError('Body must be a string')
		}

		this._body = body
		return this
	}

	setFooter(footer: string): this {
		if (typeof footer !== 'string') {
			throw new TypeError('Footer must be a string')
		}

		this._footer = footer
		return this
	}

	setContextInfo(obj: Record<string, any>): this {
		if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
			throw new TypeError('ContextInfo must be a plain object')
		}

		this._contextInfo = obj
		return this
	}

	addPayload(obj: Record<string, any>): this {
		if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
			throw new TypeError('Payload must be a plain object')
		}

		Object.assign(this._extraPayload, obj)

		return this
	}
}

export interface AIRichNode {
	id: string | null
	section: AIRichSection | null
	submessage: AIRichSubmessage | null
}

export class AIRich extends AIRichBaseBuilder {
	#client: SocketClient
	private _nodes: AIRichNode[] = []
	private _idIndex: Map<string, AIRichNode> = new Map()
	private _unsupportedTypeAlert: boolean
	private _dynamic: boolean
	private _responseId: string
	private _botResponseId: string
	private _lastMessageKey: any = null
	private _footerSections: AIRichSection[] = []
	private _botMetadataExtra: Record<string, any> = {}
	private _responseMeta: Record<string, any> = {}
	private _embeddedScreens: any[] = []
	private _signedUnifiedResponse: Buffer | null = null
	private _signedVerificationMetadata: any = null

	constructor(
		client: SocketClient,
		{ dynamic = true, unsupportedTypeAlert = true }: { dynamic?: boolean; unsupportedTypeAlert?: boolean } = {}
	) {
		if (!client) {
			throw new Error('Socket is required')
		}

		super()
		this.#client = client
		this._contextInfo = {}
		this._nodes = []
		this._idIndex = new Map()
		this._unsupportedTypeAlert = !!unsupportedTypeAlert
		this._dynamic = !!dynamic
		this._responseId = crypto.randomUUID()
		this._botResponseId = crypto.randomUUID()
		this._lastMessageKey = null
		this._footerSections = []
		this._botMetadataExtra = {}
		this._responseMeta = {}
		this._embeddedScreens = []
		this._signedUnifiedResponse = null
		this._signedVerificationMetadata = null
	}

	_dropSignature(): this {
		this._signedUnifiedResponse = null
		this._signedVerificationMetadata = null
		return this
	}

	get isSignaturePreserved(): boolean {
		return !!this._signedUnifiedResponse
	}

	addEmbeddedScreen(screen: any): this {
		if (!screen || typeof screen !== 'object' || Array.isArray(screen)) {
			throw new ContentValidationError('Embedded screens must be plain objects')
		}

		this._embeddedScreens.push(screen)
		return this._dropSignature()
	}

	setBotMetadata(extra: Record<string, any>): this {
		if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
			throw new ContentValidationError('Bot metadata must be a plain object')
		}

		this._botMetadataExtra = { ...this._botMetadataExtra, ...extra }
		return this
	}

	addFooterSection(section: AIRichSection): this {
		if (!section || typeof section !== 'object' || Array.isArray(section)) {
			throw new ContentValidationError('Footer sections must be plain objects')
		}

		this._footerSections.push(AIRich.normalizeSection(section))
		return this._dropSignature()
	}

	clearFooterSections(): this {
		this._footerSections = []
		return this._dropSignature()
	}

	loadFrom(msg: any): this {
		if (!msg) {
			throw new Error('AI Rich message needed')
		}

		const message = msg.message ?? msg

		let richResponseMessage = message?.botForwardedMessage?.message?.richResponseMessage

		if (!richResponseMessage) {
			richResponseMessage = message?.botForwardedMessage?.richResponseMessage
		}

		if (!richResponseMessage) {
			richResponseMessage = message?.richResponseMessage
		}

		if (!richResponseMessage) {
			throw new Error('richResponseMessage not found')
		}

		const messageContextInfo = message?.messageContextInfo ?? {}
		const botMetadata = messageContextInfo?.botMetadata ?? {}

		this._title = botMetadata?.messageDisclaimerText ?? ''

		this._signedUnifiedResponse = null
		this._signedVerificationMetadata = null

		this._contextInfo = clone(richResponseMessage?.contextInfo ?? {})

		const loadedSubmessages = Array.isArray(richResponseMessage?.submessages)
			? clone(richResponseMessage.submessages)
			: []

		let loadedSections: any[] = []

		const unifiedData = richResponseMessage?.unifiedResponse?.data

		if (unifiedData) {
			const rawUnified =
				Buffer.isBuffer(unifiedData) || unifiedData instanceof Uint8Array
					? Buffer.from(unifiedData)
					: Buffer.from(String(unifiedData), 'base64')

			const incomingProofs = botMetadata?.verificationMetadata?.proofs ?? []
			const carriesRealChain = incomingProofs.some((proof: any) => isParsableCertificateChain(proof?.certificateChain))

			if (rawUnified.length && carriesRealChain) {
				this._signedUnifiedResponse = rawUnified
				this._signedVerificationMetadata = clone(botMetadata.verificationMetadata)
			}

			try {
				const unifiedResponse = JSON.parse(rawUnified.toString('utf8'))

				if (Array.isArray(unifiedResponse?.sections)) {
					loadedSections = clone(unifiedResponse.sections)
				}
			} catch {}
		}

		this._nodes = []
		this._idIndex = new Map()

		const maxLength = Math.max(loadedSections.length, loadedSubmessages.length)

		for (let i = 0; i < maxLength; i++) {
			this._nodes.push({
				id: null,
				section: loadedSections[i] ?? null,
				submessage: loadedSubmessages[i] ?? null
			})
		}

		this._extraPayload = {}

		for (const [key, value] of Object.entries(message)) {
			if (key !== 'messageContextInfo' && key !== 'botForwardedMessage' && key !== 'richResponseMessage') {
				this._extraPayload[key] = clone(value)
			}
		}

		return this
	}

	setResponseMeta(meta: Record<string, any>): this {
		if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
			throw new ContentValidationError('Response metadata must be a plain object')
		}

		this._dropSignature()
		this._responseMeta = { ...this._responseMeta, ...meta }

		return this
	}

	setResponseId(id: string): this {
		if (typeof id !== 'string') {
			throw new TypeError('ID must be a string')
		}

		this._responseId = id

		return this._dropSignature()
	}

	refreshResponseId(): this {
		this._responseId = crypto.randomUUID()

		return this._dropSignature()
	}

	setBotResponseId(id: string): this {
		if (typeof id !== 'string') {
			throw new TypeError('ID must be a string')
		}

		this._botResponseId = id

		return this
	}

	refreshBotResponseId(): this {
		this._botResponseId = crypto.randomUUID()

		return this
	}

	createAlert(type: string): any {
		if (this._unsupportedTypeAlert) {
			return {
				messageType: 2,
				messageText: `[ UNSUPPORTED_TYPE - ${type}]`
			}
		}

		return undefined
	}

	addText(
		text: string,
		{ hyperlink = true, citation = true, latex = true, deeplink = true, id, replace, insertAt }: any = {}
	): this {
		if (typeof text !== 'string') {
			throw new TypeError('Text must be a string')
		}

		const { text: extractedText, inline_entities } = extractIE(text, {
			hyperlink,
			citation,
			latex,
			deeplink
		})

		const section = AIRich.newLayout('Single', {
			text: extractedText,
			...(inline_entities.length && { inline_entities }),
			__typename: 'GenAIMarkdownTextUXPrimitive'
		})

		const submessages = [
			{
				messageType: 2,
				messageText: text
			}
		].filter(Boolean)

		return this._addContent(section, submessages, {
			id,
			replace,
			insertAt
		})
	}

	addFOAText(text: string, { id, replace, insertAt }: ContentIdOptions = {}): this {
		if (typeof text !== 'string') {
			throw new TypeError('Text must be a string')
		}

		const section = AIRich.newLayout('Single', {
			text,
			__typename: 'FOATextPrimitive'
		})

		const submessages = [
			{
				messageType: 2,
				messageText: text
			}
		]

		return this._addContent(section, submessages, {
			id,
			replace,
			insertAt
		})
	}

	addCode(language: string, code: string, { id, replace, insertAt }: ContentIdOptions = {}): this {
		if (typeof language !== 'string' || typeof code !== 'string') {
			throw new TypeError('Language and code must be a string')
		}

		const meta = AIRich.tokenizer(code, language)

		const section = AIRich.newLayout('Single', {
			language,
			code_blocks: meta.unified_codeBlock,
			__typename: 'GenAICodeUXPrimitive'
		})

		const submessages = [
			{
				messageType: 5,
				codeMetadata: {
					codeLanguage: language,
					codeBlocks: meta.codeBlock
				}
			}
		]

		return this._addContent(section, submessages, {
			id,
			replace,
			insertAt
		})
	}

	addTable(
		table: string[][],
		{ hyperlink = true, citation = true, latex = true, deeplink = true, id, replace, insertAt }: any = {}
	): this {
		if (!Array.isArray(table)) {
			throw new TypeError('Table must be an array')
		}

		const meta = AIRich.toTableMetadata(table, {
			hyperlink,
			citation,
			latex,
			deeplink
		})

		const section = AIRich.newLayout('Single', {
			rows: meta.unified_rows,
			__typename: 'GenATableUXPrimitive'
		})

		const submessages = [
			{
				messageType: 4,
				tableMetadata: {
					title: meta.title,
					rows: meta.rows
				}
			}
		]

		return this._addContent(section, submessages, {
			id,
			replace,
			insertAt
		})
	}

	static MAP_DELTA = 0.05

	addMap(
		places: any[] = [],
		{
			center,
			latitudeDelta = AIRich.MAP_DELTA,
			longitudeDelta = AIRich.MAP_DELTA,
			showInfoList = true,
			motivation,
			staticMapUrl,
			staticMapDarkUrl,
			id,
			replace,
			insertAt
		}: any = {}
	): this {
		if (!Array.isArray(places) || !places.length) {
			throw new TypeError('addMap needs at least one place with a latitude and a longitude')
		}

		const points = places.map((place, index) => {
			const latitude = Number(place.latitude)
			const longitude = Number(place.longitude)
			if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
				throw new TypeError(`place ${index} needs a numeric latitude and longitude`)
			}

			return { ...place, latitude, longitude, annotationNumber: index + 1 }
		})

		const middle = (key: string): number => points.reduce((sum, point) => sum + point[key], 0) / points.length

		const submessages = [
			{
				messageType: 7,
				mapMetadata: {
					centerLatitude: Number(center?.latitude ?? middle('latitude')),
					centerLongitude: Number(center?.longitude ?? middle('longitude')),
					latitudeDelta: Number(latitudeDelta),
					longitudeDelta: Number(longitudeDelta),
					showInfoList,
					annotations: points.map(point => ({
						annotationNumber: point.annotationNumber,
						latitude: point.latitude,
						longitude: point.longitude,
						title: point.title ?? point.name ?? '',
						body: point.body ?? point.description ?? point.address ?? ''
					}))
				}
			}
		]

		const section = AIRich.newLayout('Single', {
			map_query_status: 'FETCHED',
			...(staticMapUrl
				? {
						static_map: {
							default_url: staticMapUrl,
							dark_theme_url: staticMapDarkUrl ?? staticMapUrl,
							__typename: 'GenAIMapItemStaticMap'
						}
					}
				: {}),
			...(motivation ? { motivation } : {}),
			items: points.map(point => ({
				id: String(point.id ?? point.annotationNumber),
				name: point.title ?? point.name ?? '',
				description: point.body ?? point.description ?? '',
				image_url: point.imageUrl ?? '',
				item_type: point.itemType ?? 'PLACE',
				address: {
					latitude: point.latitude,
					longitude: point.longitude,
					...(point.address ? { street_address: point.address } : {})
				},
				__typename: 'GenAIPlaceDetailsItem'
			})),
			__typename: 'GenAIMapPrimitive'
		})

		return this._addContent(section, submessages, {
			id,
			replace,
			insertAt
		})
	}

	addSource(sources: any[] = [], { id, replace, insertAt }: ContentIdOptions = {}): this {
		if (!Array.isArray(sources)) {
			throw new TypeError('Sources must be an array of strings, arrays, or objects')
		}

		const isStringArray = sources.every(item => typeof item === 'string')

		const isArrayFormat = sources.every(item => Array.isArray(item) && item.every(value => typeof value === 'string'))

		const isObjectFormat = sources.every(item => item && typeof item === 'object' && !Array.isArray(item))

		if (!isStringArray && !isArrayFormat && !isObjectFormat) {
			throw new TypeError('Sources must be a string array, array of string arrays, or array of objects')
		}

		if (isStringArray) {
			sources = [sources]
		}

		const normalizedSources = sources.map(source => {
			if (Array.isArray(source)) {
				const [icon, url, title, subtitle] = source

				return {
					icon,
					url,
					title,
					subtitle
				}
			}

			return {
				icon: source.favicon ?? source.icon ?? '',
				url: source.url ?? '',
				title: source.title ?? '',
				subtitle: source.subtitle ?? ''
			}
		})

		const source = normalizedSources.map(({ icon, url, title, subtitle }) => ({
			source_type: 'THIRD_PARTY',
			source_display_name: title,
			source_subtitle: subtitle,
			source_url: url,
			favicon: {
				url: Toolkit.resolveMedia(this.#client, icon, 'image'),
				mime_type: 'image/jpeg',
				width: 16,
				height: 16
			}
		}))

		const submessage = this.createAlert('GenAISearchResultPrimitive')

		const section = AIRich.newLayout('Single', {
			sources: source,
			__typename: 'GenAISearchResultPrimitive'
		})

		return this._addContent(section, submessage, {
			id,
			replace,
			insertAt
		})
	}

	addReels(reelsItems: any = [], { id, replace, insertAt }: ContentIdOptions = {}): this {
		if (
			!(
				(reelsItems && typeof reelsItems === 'object' && !Array.isArray(reelsItems)) ||
				(Array.isArray(reelsItems) &&
					reelsItems.every(item => item && typeof item === 'object' && !Array.isArray(item)))
			)
		) {
			throw new TypeError('Reels items must be an object or an array of objects')
		}

		const items = Array.isArray(reelsItems) ? reelsItems : [reelsItems]

		const reels = items.map(item => ({
			...item,
			_avatar: Toolkit.resolveMedia(
				this.#client,
				item.profileIconUrl ?? item.profile_url ?? item.profile ?? '',
				'image'
			),
			_thumbnail: Toolkit.resolveMedia(this.#client, item.thumbnailUrl ?? item.thumbnail ?? '', 'image')
		}))

		const section = AIRich.newLayout(
			'HScroll',
			reels.map(item => ({
				reels_url: item.videoUrl ?? item.url ?? '',
				thumbnail_url: item._thumbnail,
				creator: item.username ?? item.title ?? '',
				avatar_url: item._avatar,
				reels_title: item.reels_title ?? item.title ?? '',
				likes_count: item.likes_count ?? item.like ?? 0,
				shares_count: item.shares_count ?? item.share ?? 0,
				view_count: item.view_count ?? item.view ?? 0,
				reel_source: item.reel_source ?? item.source ?? 'IG',
				is_verified: !!(item.is_verified || item.verified),
				__typename: 'GenAIReelPrimitive'
			}))
		)

		const submessages = [
			{
				messageType: 9,
				contentItemsMetadata: {
					contentType: 1,
					itemsMetadata: reels.map(item => ({
						reelItem: {
							title: item.username ?? '',
							profileIconUrl: item._avatar,
							thumbnailUrl: item._thumbnail,
							videoUrl: item.videoUrl ?? item.url ?? ''
						}
					}))
				}
			}
		]

		return this._addContent(section, submessages, {
			id,
			replace,
			insertAt
		})
	}

	addImage(
		imageUrl: any,
		{ width, height, status = 'READY', update_text, resolveUrl = false, id, replace, insertAt }: any = {}
	): this {
		if (
			!(
				typeof imageUrl === 'string' ||
				Buffer.isBuffer(imageUrl) ||
				(Array.isArray(imageUrl) && imageUrl.every(v => typeof v === 'string' || Buffer.isBuffer(v)))
			)
		) {
			throw new TypeError('imageUrl must be string | buffer | array of string/buffer')
		}

		const list = Array.isArray(imageUrl)
			? imageUrl.map(v => {
					const url = Toolkit.resolveMedia(this.#client, v, 'image', { resolveUrl })

					return {
						imagePreviewUrl: url,
						imageHighResUrl: url,
						sourceUrl: url
					}
				})
			: (() => {
					const url = Toolkit.resolveMedia(this.#client, imageUrl, 'image', { resolveUrl })

					return [
						{
							imagePreviewUrl: url,
							imageHighResUrl: url,
							sourceUrl: url
						}
					]
				})()

		const sections = list.map(({ imagePreviewUrl }) =>
			AIRich.newLayout('Single', {
				media: {
					url: imagePreviewUrl,
					mime_type: 'image/png',
					width,
					height
				},
				imagine_type: 'IMAGE',
				status: {
					status,
					update_text
				},
				__typename: 'GenAIImaginePrimitive'
			})
		)

		const submessage = {
			messageType: 1,
			gridImageMetadata: {
				gridImageUrl: {
					imagePreviewUrl: list[0]?.imagePreviewUrl
				},
				imageUrls: list
			}
		}

		if (id && sections.length !== 1) {
			throw new Error('Cannot assign one id to multiple image sections')
		}

		return this._addContent(sections, submessage, {
			id,
			replace,
			insertAt
		})
	}

	addVideo(videoUrl: any, { autoFill = true, status = 'READY', estimatedTime, id, replace, insertAt }: any = {}): this {
		const isObjectVideo = (v: any): boolean => v && typeof v === 'object' && !Array.isArray(v) && v.url

		const isValidPrimitive =
			typeof videoUrl === 'string' ||
			Buffer.isBuffer(videoUrl) ||
			isObjectVideo(videoUrl) ||
			(Array.isArray(videoUrl) && videoUrl.every(v => typeof v === 'string' || Buffer.isBuffer(v) || isObjectVideo(v)))

		if (!isValidPrimitive) {
			throw new TypeError('videoUrl must be string | buffer | object | array')
		}

		const items = Array.isArray(videoUrl) ? videoUrl : [videoUrl]

		const alert = this.createAlert('GenAIImaginePrimitive (ANIMATE)')

		const sections: any[] = []
		const submessages: any[] = []

		for (const item of items) {
			const isObject = isObjectVideo(item)

			const url = isObject
				? Toolkit.resolveMedia(this.#client, item.url ?? '', 'video')
				: Toolkit.resolveMedia(this.#client, item, 'video')

			const bufferPromise = autoFill ? Promise.resolve(url).then(u => Toolkit.fetchBuffer(u)) : null

			const file_length =
				isObject && item.file_length !== null && item.file_length !== undefined
					? item.file_length
					: (bufferPromise?.then(b => b?.length ?? 0) ?? 0)

			const duration =
				isObject && item.duration !== null && item.duration !== undefined
					? item.duration
					: (bufferPromise?.then(b =>
							Toolkit.getMp4Duration(b, {
								silent: true
							})
						) ?? 0)

			const thumbnail =
				isObject && item.thumbnail
					? Toolkit.resolveMedia(this.#client, item.thumbnail, 'image', {
							result: 'base64',
							resize: true,
							width: 300,
							height: 300
						})
					: autoFill
						? bufferPromise?.then(b =>
								Toolkit.getMp4Preview(b, {
									time: 0,
									result: 'base64'
								})
							)
						: null

			sections.push(
				AIRich.newLayout('Single', {
					media: {
						url,
						mime_type: isObject ? (item.mime_type ?? 'video/mp4') : 'video/mp4',
						file_length,
						duration
					},
					imagine_type: 'ANIMATE',
					status: {
						status,
						estimated_completion_time:
							estimatedTime !== null && estimatedTime !== undefined
								? Math.floor((Date.now() + estimatedTime) / 1000)
								: undefined
					},
					thumbnail: {
						raw_media: thumbnail
					},
					__typename: 'GenAIImaginePrimitive'
				})
			)
		}

		if (alert !== undefined) {
			submessages.push(alert)
		}

		if (submessages.length > 1) {
			throw new Error('Video content can only have one submessage')
		}

		return this._addContent(sections, submessages[0], {
			id,
			replace,
			insertAt
		})
	}

	addProduct(data: any = {}, { id, replace, insertAt }: ContentIdOptions = {}): this {
		if (
			!(
				(data && typeof data === 'object' && !Array.isArray(data)) ||
				(Array.isArray(data) && data.every(item => item && typeof item === 'object' && !Array.isArray(item)))
			)
		) {
			throw new TypeError('Product items must be an object or an array of objects')
		}

		const items = Array.isArray(data) ? data : [data]

		const product = items.map(item => ({
			title: item.title,
			brand: item.brand,
			price: item.price,
			sale_price: item.sale_price,
			product_url: item.product_url ?? item.url,
			image: {
				url: Toolkit.resolveMedia(this.#client, item.image_url ?? item.image, 'image')
			},
			additional_images: [
				{
					url: Toolkit.resolveMedia(this.#client, item.icon_url ?? item.icon, 'image')
				}
			],
			__typename: 'GenAIProductItemCardPrimitive'
		}))

		const section = AIRich.newLayout(
			Array.isArray(data) ? 'HScroll' : 'Single',
			Array.isArray(data) ? product : product[0]
		)

		const submessage = this.createAlert('GenAIProductItemCardPrimitive')

		return this._addContent(section, submessage, {
			id,
			replace,
			insertAt
		})
	}

	addPost(data: any = {}, { id, replace, insertAt }: ContentIdOptions = {}): this {
		if (
			!(
				(data && typeof data === 'object' && !Array.isArray(data)) ||
				(Array.isArray(data) && data.every(item => item && typeof item === 'object' && !Array.isArray(item)))
			)
		) {
			throw new TypeError('Post items must be an object or an array of objects')
		}

		const posts = Array.isArray(data) ? data : [data]

		const primitives = posts.map(p => ({
			title: p.title ?? '',
			subtitle: p.subtitle ?? '',
			username: p.username ?? '',
			profile_picture_url: Toolkit.resolveMedia(
				this.#client,
				p.profile_picture_url ?? p.profile_url ?? p.profile ?? '',
				'image'
			),
			is_verified: !!(p.is_verified || p.verified),
			thumbnail_url: Toolkit.resolveMedia(this.#client, p.thumbnail_url ?? p.thumbnail ?? '', 'image'),
			post_caption: p.post_caption ?? p.caption ?? '',
			likes_count: p.likes_count ?? p.like ?? 0,
			comments_count: p.comments_count ?? p.comment ?? 0,
			shares_count: p.shares_count ?? p.share ?? 0,
			post_url: p.post_url ?? p.url ?? '',
			post_deeplink: p.post_deeplink ?? p.deeplink ?? '',
			source_app: p.source_app || p.source || 'INSTAGRAM',
			footer_label: p.footer_label ?? p.footer ?? '',
			footer_icon: Toolkit.resolveMedia(this.#client, p.footer_icon ?? p.icon ?? '', 'image'),
			is_carousel: posts.length > 1,
			orientation: p.orientation ?? 'LANDSCAPE',
			post_type: p.post_type ?? 'VIDEO',
			__typename: 'GenAIPostPrimitive'
		}))

		const section = AIRich.newLayout('HScroll', primitives)

		const submessage = this.createAlert('GenAIPostPrimitive')

		return this._addContent(section, submessage, {
			id,
			replace,
			insertAt
		})
	}

	addMetadata(text: string, { id, replace, insertAt }: ContentIdOptions = {}): this {
		if (typeof text !== 'string') {
			throw new TypeError('Text must be a string')
		}

		const section = AIRich.newLayout('Single', {
			text,
			__typename: 'GenAIMetadataTextPrimitive'
		})

		const submessage = {
			messageType: 2,
			messageText: text
		}

		return this._addContent(section, submessage, {
			id,
			replace,
			insertAt
		})
	}

	addTip(text: string, { id, replace, insertAt }: ContentIdOptions = {}): this {
		if (typeof text !== 'string') {
			throw new TypeError('Text must be a string')
		}

		const section = AIRich.newLayout('Single', {
			text: 'ⓘ ' + text,
			__typename: 'GenAIMetadataTextPrimitive'
		})

		const submessage = {
			messageType: 2,
			messageText: text
		}

		return this._addContent(section, submessage, {
			id,
			replace,
			insertAt
		})
	}

	addWidget(data: any, { layout, id, replace, insertAt, ...options }: any = {}): this {
		if (
			!(
				(data && typeof data === 'object' && !Array.isArray(data)) ||
				(Array.isArray(data) && data.every(item => item && typeof item === 'object' && !Array.isArray(item)))
			)
		) {
			throw new TypeError('Widget must be an object or an array of objects')
		}

		const isArray = Array.isArray(data)

		const items = isArray ? data : [data]

		const widgets = items.map(item => ({
			__typename: 'GenAI3PExtWidgetPrimitive',

			header: {
				__typename: 'GenAI3PExtWidgetStandardHeader',
				title: item.title ?? '',
				...(item.header ?? {})
			},

			body: {
				__typename: 'GenAI3PExtCalendarEventList',
				sections: item.sections ?? [],

				ctas: (item.actions ?? []).map((action: any) => ({
					__typename: 'GenAI3PExtWidgetCTA',
					label: action.label ?? '',
					state: action.state ?? 'PENDING',
					kind: action.kind ?? 'OTHER',
					tool_call_id: action.tool_call_id ?? action.id ?? '',

					...(action.toast && {
						toast: {
							__typename: 'GenAI3PExtWidgetToast',
							label: action.toast.label ?? action.label ?? ''
						}
					})
				})),

				...(item.body ?? {})
			}
		}))

		const section = AIRich.newLayout(
			layout ?? (isArray ? 'HScroll' : 'Single'),
			isArray ? widgets : widgets[0],
			options
		)

		const submessage = this.createAlert('GenAI3PExtWidgetStandardHeader')

		return this._addContent(section, submessage, {
			id,
			replace,
			insertAt
		})
	}

	addFooterAction(data: any, { layout, id, replace, insertAt, ...options }: any = {}): this {
		if (
			!(
				(data && typeof data === 'object' && !Array.isArray(data)) ||
				(Array.isArray(data) && data.every(item => item && typeof item === 'object' && !Array.isArray(item)))
			)
		) {
			throw new TypeError('Footer action must be an object or an array of objects')
		}

		const isArray = Array.isArray(data)

		const items = isArray ? data : [data]

		const actions = items.map(item => ({
			__typename: 'GenAIFooterActionPrimitive',

			cta_text: item.text ?? item.cta_text ?? '',

			cta_type: item.type ?? item.cta_type ?? 'OPEN_FULL_VIEW',

			cta_url: item.url ?? item.cta_url ?? ''
		}))

		const section = AIRich.newLayout(
			layout ?? (isArray ? 'HScroll' : 'Single'),
			isArray ? actions : actions[0],
			options
		)

		const submessage = this.createAlert('GenAIFooterActionPrimitive')

		return this._addContent(section, submessage, {
			id,
			replace,
			insertAt
		})
	}

	addSuggest(suggestion: string | string[], { scroll = true, layout, id, replace, insertAt }: any = {}): this {
		if (
			!(typeof suggestion === 'string' || (Array.isArray(suggestion) && suggestion.every(v => typeof v === 'string')))
		) {
			throw new TypeError('Suggestion must be a string or array of strings')
		}

		const suggest = Array.isArray(suggestion)
			? suggestion.map(text => ({
					prompt_text: text,
					prompt_type: 'SUGGESTED_PROMPT',
					__typename: 'GenAIFollowUpSuggestionPillPrimitive'
				}))
			: [
					{
						prompt_text: suggestion,
						prompt_type: 'SUGGESTED_PROMPT',
						__typename: 'GenAIFollowUpSuggestionPillPrimitive'
					}
				]

		const type = layout ?? (suggest.length === 1 ? 'Single' : scroll ? 'HScroll' : 'ActionRow')

		const section = AIRich.newLayout(type, type === 'Single' ? suggest[0] : suggest, {
			__typename: AIRich.SECTION_TYPENAME
		})

		const submessage = this.createAlert('GenAIFollowUpSuggestionPillPrimitive')

		return this._addContent(section, submessage, {
			id,
			replace,
			insertAt
		})
	}

	async build(
		jid: string,
		{
			forwarded = false,
			forwardWrapper = false,
			notification = false,
			includesUnifiedResponse = true,
			includesSubmessages = true,
			botJid = undefined,
			forwardingScore = 1,
			botEntryPointOrigin = AIRich.BOT_ENTRY_POINT_META_AI_FORWARD,
			messageSharing = true,
			disclaimerText = '',
			verification = 'auto',
			quoted,
			quotedParticipant,
			messageId,
			...options
		}: AIRichBuildOptions = {}
	): Promise<any> {
		const forward = forwarded
			? {
					forwardingScore,
					isForwarded: true,
					...(botJid ? { forwardedAiBotMessageInfo: { botJid } } : {}),
					forwardOrigin: AIRich.FORWARD_ORIGIN_META_AI,
					...(messageSharing
						? {
								botMessageSharingInfo: {
									botEntryPointOrigin,
									forwardScore: forwardingScore
								}
							}
						: {})
				}
			: {}

		const notif = notification
			? {
					sessionTransparencyMetadata: {
						...(disclaimerText ? { disclaimerText } : {}),
						hcaId: `hca_${Date.now()}`,
						sessionTransparencyType: 1
					}
				}
			: {}

		const qObj = quoted
			? {
					stanzaId: quoted?.key?.id || quoted?.id,
					participant: quotedParticipant || quoted?.key?.participant || quoted?.participant || quoted?.key?.remoteJid,
					quotedType: 0,
					quotedMessage: typeof quoted === 'object' && quoted !== null ? (quoted.message ?? quoted) : undefined
				}
			: {}

		const resolvedSections = (await waitAllPromises(this._sections)).map((section: any) =>
			AIRich.normalizeSection(section)
		)

		const sections = this._footer
			? [
					...resolvedSections,
					AIRich.newLayout('Single', {
						text: this._footer,
						__typename: 'GenAIMetadataTextPrimitive'
					})
				]
			: resolvedSections

		const footerSections = (await waitAllPromises(this._footerSections)).map((section: any) =>
			AIRich.normalizeSection(section)
		)
		const embeddedScreens = await waitAllPromises(this._embeddedScreens)

		if (this._dynamic && !this._signedUnifiedResponse) {
			this.refreshResponseId()
			this.refreshBotResponseId()
		}

		const carriesMetaSignature = !!this._signedVerificationMetadata

		let verificationField: any
		let verificationState: string
		if (carriesMetaSignature) {
			verificationField = this._signedVerificationMetadata
			verificationState = 'preserved'
		} else if (verification === 'placeholder') {
			verificationField = AIRich.generateVerificationMetadata()
			verificationState = 'placeholder'
		} else {
			verificationField = undefined
			verificationState = 'omitted'
		}

		const built: any = generateWAMessageFromContent(
			jid,
			{
				messageContextInfo: {
					deviceListMetadata: {},
					deviceListMetadataVersion: 2,
					botMetadata: {
						...(this._title ? { messageDisclaimerText: this._title } : {}),
						...notif,
						...(verificationField ? { verificationMetadata: verificationField } : {}),
						botResponseId: this._botResponseId,
						...this._botMetadataExtra
					}
				},
				...this._extraPayload,
				...AIRich.wrapRichResponse(
					{
						messageType: 1,
						submessages: includesSubmessages ? await waitAllPromises(this._submessages) : [],
						unifiedResponse: {
							data:
								includesUnifiedResponse && this._signedUnifiedResponse
									? this._signedUnifiedResponse
									: includesUnifiedResponse
										? Buffer.from(
												Toolkit.stringifyEscaped({
													response_id: this._responseId,
													...this._responseMeta,
													sections,
													...(footerSections.length ? { footer_sections: footerSections } : {}),
													...(embeddedScreens.length ? { embedded_screens: embeddedScreens } : {})
												})
											).toString('base64')
										: ''
						},
						contextInfo: {
							...forward,
							...qObj,
							...this._contextInfo
						}
					},
					forwardWrapper
				)
			} as WAMessageContent,
			{ messageId: messageId || generateMessageIDV2(), ...options } as MessageGenerationOptions
		)

		built.aiVerification = verificationState

		return built
	}

	async buildEdit(
		targetJid: string,
		targetId: string,
		{ msg, messageId, forwardWrapper = false, ...options }: any = {}
	): Promise<any> {
		if (!msg) {
			msg = (await this.build(targetJid, { forwardWrapper, ...options })).message
		}

		const editedMessage = msg

		if (!editedMessage) {
			throw new Error('buildEdit: msg does not contain a rich response')
		}

		const protocolMessage = {
			key: {
				remoteJid: targetJid,
				fromMe: true,
				id: targetId
			},
			type: 14,
			editedMessage
		}

		return generateWAMessageFromContent(
			targetJid,
			forwardWrapper ? { botForwardedMessage: { message: { protocolMessage } } } : { protocolMessage },
			{ messageId: messageId || generateMessageIDV2(), ...options } as MessageGenerationOptions
		)
	}

	async sendEdit(
		jid: string,
		id: string,
		{ msg, messageId, additionalNodes = [], additionalAttributes = {}, ...options }: any = {}
	): Promise<any> {
		jid = jid ?? this._lastMessageKey?.remoteJid
		id = id ?? this._lastMessageKey?.id

		if (!jid) {
			throw new Error('JID is required')
		}

		if (!id) {
			throw new Error('Message id is required')
		}

		const msgEdit = await this.buildEdit(jid, id, {
			msg,
			messageId: messageId || generateMessageIDV2(),
			...options
		})

		await this.#client.relayMessage(jid, msgEdit.message, {
			messageId: msgEdit.key.id,
			additionalNodes,
			// el edit de una tarjeta rica se marca en la stanza, igual que el
			// edit normal de messages-send; sin esto el cliente lo trata como
			// protocolMessage suelto y no reemplaza la tarjeta
			additionalAttributes: { ...additionalAttributes, edit: '1' }
		})

		return msgEdit
	}

	async send(
		jid: string,
		{
			bypassDownload = true,
			forwarded = false,
			notification = false,
			includesUnifiedResponse = true,
			includesSubmessages = true,
			messageId,
			additionalNodes = [],
			...options
		}: AIRichSendOptions = {}
	): Promise<any> {
		const msg: any = await this.build(jid, {
			forwarded,
			notification,
			includesUnifiedResponse,
			includesSubmessages,
			messageId,
			...options
		})

		if (msg.aiVerification === 'placeholder') {
			AIRich._warnPlaceholderSignature(this.#client)
		}

		// Tarjeta GenAI con media + bypassDownload: la primera stanza va solo
		// con submessages, sin unifiedResponse; el edit de abajo lleva el
		// mensaje completo. Sin media se conserva el flujo anterior (completo
		// primero, edit idéntico después).
		// Como Elaina: una unifiedResponse firmada/preservada nunca se quita
		// de la primera stanza (rompería la firma de Meta).
		const stripMedia =
			includesUnifiedResponse &&
			bypassDownload &&
			!this._signedUnifiedResponse &&
			builtMessageHasMediaPrimitive(msg.message)
		const firstStanza = stripMedia ? stripAIRichUnifiedResponse(msg.message) : msg.message

		await this.#client.relayMessage(msg.key.remoteJid, firstStanza, {
			messageId: msg.key.id,
			additionalNodes,
			...options
		})

		if (includesUnifiedResponse && bypassDownload) {
			try {
				await this.sendEdit(jid, msg.key.id, {
					msg: msg.message
				})
			} catch (error: any) {
				error.relayedKey = msg.key
				throw error
			}
		}

		this._lastMessageKey = msg.key

		return msg
	}

	static VERSION = VERSION

	static tokenizer(code: string, lang = 'javascript'): any {
		const keywordsMap: Record<string, Set<string>> = {
			javascript: new Set([
				'break',
				'case',
				'catch',
				'continue',
				'debugger',
				'delete',
				'do',
				'else',
				'finally',
				'for',
				'function',
				'if',
				'in',
				'instanceof',
				'new',
				'return',
				'switch',
				'this',
				'throw',
				'try',
				'typeof',
				'var',
				'void',
				'while',
				'with',
				'true',
				'false',
				'null',
				'undefined',
				'class',
				'const',
				'let',
				'super',
				'extends',
				'export',
				'import',
				'yield',
				'static',
				'constructor',
				'async',
				'await',
				'get',
				'set'
			]),

			typescript: new Set([
				'abstract',
				'any',
				'as',
				'asserts',
				'bigint',
				'boolean',
				'declare',
				'enum',
				'implements',
				'infer',
				'interface',
				'is',
				'keyof',
				'module',
				'namespace',
				'never',
				'readonly',
				'require',
				'number',
				'object',
				'override',
				'private',
				'protected',
				'public',
				'satisfies',
				'string',
				'symbol',
				'type',
				'unknown',
				'using',
				'from',
				'break',
				'case',
				'catch',
				'continue',
				'do',
				'else',
				'finally',
				'for',
				'function',
				'if',
				'new',
				'return',
				'switch',
				'this',
				'throw',
				'try',
				'var',
				'void',
				'while',
				'class',
				'const',
				'let',
				'extends',
				'import',
				'export',
				'async',
				'await'
			]),

			python: new Set([
				'False',
				'None',
				'True',
				'and',
				'as',
				'assert',
				'async',
				'await',
				'break',
				'class',
				'continue',
				'def',
				'del',
				'elif',
				'else',
				'except',
				'finally',
				'for',
				'from',
				'global',
				'if',
				'import',
				'in',
				'is',
				'lambda',
				'nonlocal',
				'not',
				'or',
				'pass',
				'raise',
				'return',
				'try',
				'while',
				'with',
				'yield'
			]),

			java: new Set([
				'abstract',
				'assert',
				'boolean',
				'break',
				'byte',
				'case',
				'catch',
				'char',
				'class',
				'const',
				'continue',
				'default',
				'do',
				'double',
				'else',
				'enum',
				'extends',
				'final',
				'finally',
				'float',
				'for',
				'goto',
				'if',
				'implements',
				'import',
				'instanceof',
				'int',
				'interface',
				'long',
				'native',
				'new',
				'package',
				'private',
				'protected',
				'public',
				'return',
				'short',
				'static',
				'strictfp',
				'super',
				'switch',
				'synchronized',
				'this',
				'throw',
				'throws',
				'transient',
				'try',
				'void',
				'volatile',
				'while'
			]),

			golang: new Set([
				'break',
				'case',
				'chan',
				'const',
				'continue',
				'default',
				'defer',
				'else',
				'fallthrough',
				'for',
				'func',
				'go',
				'goto',
				'if',
				'import',
				'interface',
				'map',
				'package',
				'range',
				'return',
				'select',
				'struct',
				'switch',
				'type',
				'var'
			]),

			c: new Set([
				'auto',
				'break',
				'case',
				'char',
				'const',
				'continue',
				'default',
				'do',
				'double',
				'else',
				'enum',
				'extern',
				'float',
				'for',
				'goto',
				'if',
				'int',
				'long',
				'register',
				'return',
				'short',
				'signed',
				'sizeof',
				'static',
				'struct',
				'switch',
				'typedef',
				'union',
				'unsigned',
				'void',
				'volatile',
				'while'
			]),

			cpp: new Set([
				'alignas',
				'alignof',
				'and',
				'auto',
				'bool',
				'break',
				'case',
				'catch',
				'class',
				'const',
				'constexpr',
				'continue',
				'delete',
				'do',
				'double',
				'else',
				'enum',
				'explicit',
				'export',
				'extern',
				'false',
				'float',
				'for',
				'friend',
				'if',
				'inline',
				'int',
				'long',
				'mutable',
				'namespace',
				'new',
				'noexcept',
				'nullptr',
				'operator',
				'private',
				'protected',
				'public',
				'return',
				'short',
				'signed',
				'sizeof',
				'static',
				'struct',
				'switch',
				'template',
				'this',
				'throw',
				'true',
				'try',
				'typedef',
				'typename',
				'union',
				'unsigned',
				'using',
				'virtual',
				'void',
				'while'
			]),

			php: new Set([
				'abstract',
				'and',
				'array',
				'as',
				'break',
				'callable',
				'case',
				'catch',
				'class',
				'clone',
				'const',
				'continue',
				'declare',
				'default',
				'do',
				'echo',
				'else',
				'elseif',
				'empty',
				'enddeclare',
				'endfor',
				'endforeach',
				'endif',
				'endswitch',
				'endwhile',
				'extends',
				'final',
				'finally',
				'fn',
				'for',
				'foreach',
				'function',
				'global',
				'goto',
				'if',
				'implements',
				'include',
				'include_once',
				'instanceof',
				'interface',
				'match',
				'namespace',
				'new',
				'null',
				'or',
				'private',
				'protected',
				'public',
				'require',
				'require_once',
				'return',
				'static',
				'switch',
				'throw',
				'trait',
				'try',
				'use',
				'var',
				'while',
				'yield'
			]),

			rust: new Set([
				'as',
				'break',
				'const',
				'continue',
				'crate',
				'else',
				'enum',
				'extern',
				'false',
				'fn',
				'for',
				'if',
				'impl',
				'in',
				'let',
				'loop',
				'match',
				'mod',
				'move',
				'mut',
				'pub',
				'ref',
				'return',
				'self',
				'Self',
				'static',
				'struct',
				'super',
				'trait',
				'true',
				'type',
				'unsafe',
				'use',
				'where',
				'while'
			]),

			html: new Set([
				'html',
				'head',
				'body',
				'div',
				'span',
				'p',
				'a',
				'img',
				'video',
				'audio',
				'script',
				'style',
				'link',
				'meta',
				'form',
				'input',
				'button',
				'table',
				'tr',
				'td',
				'th',
				'ul',
				'ol',
				'li',
				'section',
				'article',
				'header',
				'footer',
				'nav',
				'main'
			]),

			bash: new Set([
				'if',
				'then',
				'else',
				'elif',
				'fi',
				'for',
				'while',
				'do',
				'done',
				'case',
				'esac',
				'function',
				'in',
				'select',
				'until',
				'break',
				'continue',
				'return',
				'export',
				'readonly',
				'local',
				'declare'
			]),

			markdown: new Set(['#', '##', '###', '####', '#####', '######'])
		}

		if (!lang || lang === 'txt' || lang === 'text' || lang === 'plaintext') {
			return {
				codeBlock: [
					{
						codeContent: code,
						highlightType: 0
					}
				],
				unified_codeBlock: [
					{
						content: code,
						type: 'DEFAULT'
					}
				]
			}
		}

		const TYPE_MAP: Record<number, string> = {
			0: 'DEFAULT',
			1: 'KEYWORD',
			2: 'METHOD',
			3: 'STR',
			4: 'NUMBER',
			5: 'COMMENT'
		}

		const keywords = keywordsMap[lang.toLowerCase()] || new Set<string>()
		const tokens: any[] = []

		let i = 0

		const push = (content: string, type: number): void => {
			if (!content) {
				return
			}

			const last = tokens[tokens.length - 1]

			const sameType = last?.highlightType === type

			if (last && sameType) {
				last.codeContent += content
			} else {
				tokens.push({
					codeContent: content,
					highlightType: type
				})
			}
		}

		const isIdentifier = (char: string): boolean => {
			switch (lang.toLowerCase()) {
				case 'css':
					return /[a-zA-Z0-9_$-]/.test(char)

				case 'html':
					return /[a-zA-Z0-9_$:-]/.test(char)

				default:
					return /[a-zA-Z0-9_$]/.test(char)
			}
		}

		while (i < code.length) {
			const c = code.charAt(i)

			if (/\s/.test(c)) {
				const s = i

				while (i < code.length && /\s/.test(code.charAt(i))) {
					i++
				}

				push(code.slice(s, i), 0)
				continue
			}

			if ((c === '/' && code.charAt(i + 1) === '/') || (c === '#' && ['python', 'bash'].includes(lang))) {
				const s = i

				while (i < code.length && code.charAt(i) !== '\n') {
					i++
				}

				push(code.slice(s, i), 5)
				continue
			}

			if (c === '"' || c === "'" || c === '`') {
				const s = i
				const q = c

				i++

				while (i < code.length) {
					if (code.charAt(i) === '\\' && i + 1 < code.length) {
						i += 2
					} else if (code.charAt(i) === q) {
						i++
						break
					} else {
						i++
					}
				}

				push(code.slice(s, i), 3)
				continue
			}

			if (/[0-9]/.test(c)) {
				const s = i

				while (i < code.length && /[0-9._]/.test(code.charAt(i))) {
					i++
				}

				push(code.slice(s, i), 4)
				continue
			}

			if (/[a-zA-Z_$]/.test(c)) {
				const s = i

				while (i < code.length && isIdentifier(code.charAt(i))) {
					i++
				}

				const word = code.slice(s, i)

				let type = 0

				if (keywords.has(word)) {
					type = 1
				} else if (lang === 'css') {
					let j = i

					while (j < code.length && /\s/.test(code.charAt(j))) {
						j++
					}

					if (code.charAt(j) === ':') {
						type = 1
					}
				} else if (lang === 'html') {
					let p = s - 1

					while (p >= 0 && /\s/.test(code.charAt(p))) {
						p--
					}

					if (code.charAt(p) === '<' || (code.charAt(p) === '/' && code.charAt(p - 1) === '<')) {
						type = 1
					}
				}

				if (type === 0) {
					let j = i

					while (j < code.length && /\s/.test(code.charAt(j))) {
						j++
					}

					if (code.charAt(j) === '(') {
						type = 2
					}
				}

				push(word, type)
				continue
			}

			push(c, 0)
			i++
		}

		return {
			codeBlock: tokens,
			unified_codeBlock: tokens.map(t => ({
				content: t.codeContent,
				type: TYPE_MAP[t.highlightType]
			}))
		}
	}

	static toTableMetadata(
		arr: string[][],
		{ hyperlink = true, citation = true, latex = true, deeplink = true }: ExtractIEOptions = {}
	): any {
		if (!Array.isArray(arr) || !arr.every(row => Array.isArray(row) && row.every(cell => typeof cell === 'string'))) {
			throw new TypeError('Table must be a nested array of strings')
		}

		const [header, ...rows] = arr

		if (!header) {
			throw new TypeError('Table must be a non-empty nested array of strings')
		}

		const maxLen = Math.max(header.length, ...rows.map(r => r.length))

		const normalize = (r: string[]): string[] => [...r, ...Array(maxLen - r.length).fill('')]

		const unified_rows = [
			{
				is_header: true,
				cells: normalize(header)
			},
			...rows.map(r => ({
				is_header: false,
				cells: normalize(r)
			}))
		].map(row => {
			const markdown_cells = row.cells.map(cell => {
				const extracted = extractIE(cell, { hyperlink, citation, latex, deeplink })

				return {
					text: extracted.text,
					...(extracted.inline_entities.length ? { inline_entities: extracted.inline_entities } : {})
				}
			})

			return {
				...row,
				...(markdown_cells.some(c => (c as any).inline_entities?.length) ? { markdown_cells } : {})
			}
		})

		const rowsMeta = unified_rows.map(r => ({
			items: r.cells,
			...(r.is_header ? { isHeading: true } : {})
		}))

		return {
			title: '',
			rows: rowsMeta,
			unified_rows
		}
	}

	static isMetaSignature(verificationMetadata: any): boolean {
		const chain = verificationMetadata?.proofs?.[0]?.certificateChain?.[0]
		if (!chain) {
			return false
		}

		const bytes = Buffer.isBuffer(chain) ? chain : Buffer.from(String(chain), 'base64')
		return !bytes.subarray(0, AIRich.PLACEHOLDER_MARKER.length).equals(AIRich.PLACEHOLDER_MARKER)
	}

	static _placeholderWarned = false

	static _warnPlaceholderSignature(client: SocketClient): void {
		if (AIRich._placeholderWarned) {
			return
		}

		AIRich._placeholderWarned = true
		const message =
			'AIRich: verification: "placeholder" memasang proof palsu, jadi status verifikasinya FAILED dan ' +
			'kartu ini termasker di klien yang mengaktifkan ai_rich_response_unknown_sender_verification_masking_enabled. ' +
			'Bawaannya "auto" (proof dihilangkan, status UNKNOWN) tidak kena cabang masking itu. ' +
			'Untuk kartu yang pasti tampil pakai Button/ButtonV2/Carousel, atau teruskan jawaban Meta AI asli lewat forwardRichResponse.'
		const logger = client?.logger ?? client?.ev?.logger
		if (logger?.warn) {
			logger.warn({ gate: 'ai_rich_response_unknown_sender_verification_masking_enabled' }, message)
		} else {
			console.warn(message)
		}
	}

	static PLACEHOLDER_MARKER = Buffer.from(`NIXEL.MessageBuilderV${VERSION}`)

	static generateVerificationMetadata(): any {
		const signatureMaterial = Buffer.from(
			`\u004E\u0049\u0058\u0045\u004C\u002E\u004D\u0065\u0073\u0073\u0061\u0067\u0065\u0042\u0075\u0069\u006C\u0064\u0065\u0072\u0056${VERSION}\u002D\u0056\u0065\u0072\u0069\u0066\u0069\u0063\u0061\u0074\u0069\u006F\u006E\u0053\u0069\u0067\u006E\u0061\u0074\u0075\u0072\u0065\u002E\u004D\u0065\u0074\u0061\u0064\u0061\u0074\u0061`
		)

		const certificateMaterial = Buffer.from(
			`\u004E\u0049\u0058\u0045\u004C\u002E\u004D\u0065\u0073\u0073\u0061\u0067\u0065\u0042\u0075\u0069\u006C\u0064\u0065\u0072\u0056${VERSION}\u002D\u0043\u0065\u0072\u0074\u0069\u0066\u0069\u0063\u0061\u0074\u0065\u0043\u0068\u0061\u0069\u006E\u002E\u004D\u0065\u0074\u0061\u0064\u0061\u0074\u0061`
		)

		const signature = Buffer.concat([signatureMaterial, crypto.randomBytes(64 - signatureMaterial.length)]).toString(
			'base64'
		)

		const certificateChain = [
			Buffer.concat([certificateMaterial, crypto.randomBytes(684 - certificateMaterial.length)]).toString('base64'),

			Buffer.concat([certificateMaterial, crypto.randomBytes(892 - certificateMaterial.length)]).toString('base64')
		]

		return {
			proofs: [
				{
					version: 1,
					useCase: 1,
					signature,
					certificateChain
				}
			]
		}
	}

	// JID del bot de Meta AI. El original lo usaba como `botJid` por defecto;
	// en este port NO se usa por defecto (ver cabecera): `build`/`send`
	// parten de `botJid: undefined` y `forwarded: false`.
	static DEFAULT_BOT_JID = '867051314767696@bot'

	static FORWARD_ORIGIN_META_AI = 4

	static BOT_ENTRY_POINT_META_AI_FORWARD = 31

	static wrapRichResponse(richResponseMessage: any, forwardWrapper = false): any {
		return forwardWrapper ? { botForwardedMessage: { message: { richResponseMessage } } } : { richResponseMessage }
	}

	static LAYOUT_FIELDS: Record<string, string> = Object.freeze({
		Single: 'primitive',
		Grid: 'primitives',
		HScroll: 'primitives',
		VStack: 'primitives',
		ActionRow: 'primitives',
		AddonAction: 'primitives',
		FlexibleCountGrid: 'primitives',
		RichListItem: 'text_content',
		MultipleResponse: 'responses',
		IGSuggestedBloomCard: 'primitives'
	})

	static SECTION_TYPENAME = 'GenAIUnifiedResponseSection'

	static UNIFIED_RESPONSE_TYPENAME = 'XMSGGenAIUnifiedResponse'

	static normalizeSection(section: AIRichSection): AIRichSection {
		return section
	}

	static newLayout(name: string, data: any, extra: Record<string, any> = {}): AIRichSection {
		const field = AIRich.LAYOUT_FIELDS[name] ?? (Array.isArray(data) ? 'primitives' : 'primitive')
		return {
			...extra,
			view_model: {
				[field]: data,
				__typename: `GenAI${name}LayoutViewModel`
			}
		}
	}

	_makeNode(
		id: string | null | undefined,
		section: AIRichSection | null,
		submessage: AIRichSubmessage | null
	): AIRichNode {
		return { id: id ?? null, section: section ?? null, submessage: submessage ?? null }
	}

	_registerId(node: AIRichNode, id: string): void {
		if (id === undefined || id === null || id === '') {
			return
		}

		if (typeof id !== 'string') {
			throw new ContentValidationError('Item id must be a string', { id })
		}

		if (this._idIndex.has(id)) {
			throw new DuplicateIdError(id)
		}

		node.id = id
		this._idIndex.set(id, node)
	}

	_unregisterId(node: AIRichNode | undefined): void {
		if (!node) {
			return
		}

		if (node.id && this._idIndex.get(node.id) === node) {
			this._idIndex.delete(node.id)
		}
	}

	hasId(id: string): boolean {
		return typeof id === 'string' && this._idIndex.has(id)
	}

	getIds(): string[] {
		return [...this._idIndex.keys()]
	}

	peek(id: string): { id: string | null; section: AIRichSection | null; submessage: AIRichSubmessage | null } | null {
		const node = this._idIndex.get(id)

		if (!node) {
			return null
		}

		return {
			id: node.id,
			section: node.section,
			submessage: node.submessage
		}
	}

	assignId(index: number, id: string): this {
		if (!Number.isInteger(index) || index < 0 || index >= this._nodes.length) {
			throw new InvalidTargetError(`Node index ${index} is out of range (0-${this._nodes.length - 1})`, { index })
		}

		// index was validated in range above, so the node exists
		const node = this._nodes[index]!

		if (node.id) {
			throw new AIRichError(`Node at index ${index} already has id "${node.id}"`, 'ALREADY_HAS_ID', {
				index,
				id: node.id
			})
		}

		this._registerId(node, id)

		return this
	}

	_getNode(id: string): AIRichNode {
		if (typeof id !== 'string' || !id) {
			throw new ContentValidationError('Item id must be a non-empty string', { id })
		}

		const node = this._idIndex.get(id)

		if (!node) {
			throw new ItemNotFoundError(id, this.getIds())
		}

		return node
	}

	_resolveTarget(target: string | [string, number]): { id: string; offset: number } {
		if (Array.isArray(target)) {
			if (target.length < 1 || target.length > 2) {
				throw new ContentValidationError('Target must be id or [id, offset]', { target })
			}

			const [id, offset = 0] = target

			if (typeof id !== 'string' || !id) {
				throw new ContentValidationError('Target id must be a non-empty string', { target })
			}

			if (!Number.isInteger(offset)) {
				throw new ContentValidationError('Offset must be an integer', { target })
			}

			return { id, offset }
		}

		if (typeof target !== 'string' || !target) {
			throw new ContentValidationError('Target must be a non-empty id or [id, offset]', { target })
		}

		return { id: target, offset: 0 }
	}

	_resolveNodeIndex(target: string | [string, number]): {
		id: string
		offset: number
		baseIndex: number
		index: number
	} {
		const { id, offset } = this._resolveTarget(target)
		const node = this._getNode(id)
		const baseIndex = this._nodes.indexOf(node)

		if (baseIndex === -1) {
			throw new InvalidTargetError(`Item id "${id}" is registered but not present in the node list (internal desync)`, {
				id
			})
		}

		const index = baseIndex + offset

		if (index < 0 || index >= this._nodes.length) {
			throw new InvalidTargetError(
				`Target "${id}" with offset ${offset} resolves to index ${index}, which is out of range (0-${this._nodes.length - 1})`,
				{ id, offset, index }
			)
		}

		return { id, offset, baseIndex, index }
	}

	_validateSections(section: AIRichSection | AIRichSection[]): AIRichSection[] {
		const items = Array.isArray(section) ? section : [section]

		if (!items.length) {
			throw new ContentValidationError('At least one section is required')
		}

		for (const item of items) {
			if (!item || typeof item !== 'object' || Array.isArray(item)) {
				throw new ContentValidationError('Sections must be plain objects')
			}
		}

		return items.map(item => AIRich.normalizeSection(item))
	}

	_validateSubmessages(submessage: any): AIRichSubmessage[] {
		if (submessage === undefined || submessage === null) {
			return []
		}

		const items = Array.isArray(submessage) ? submessage : [submessage]

		for (const item of items) {
			if (!item || typeof item !== 'object' || Array.isArray(item)) {
				throw new ContentValidationError('Submessages must be plain objects')
			}
		}

		return items
	}

	_pairSubmessages(sections: AIRichSection[], submessages: AIRichSubmessage[]): (AIRichSubmessage | null)[] {
		const n = sections.length
		const m = submessages.length

		if (m === 0) {
			return sections.map(() => null)
		}

		if (m === 1) {
			return sections.map((_, i) => (i === 0 ? (submessages[0] ?? null) : null))
		}

		if (m === n) {
			return submessages
		}

		throw new ContentValidationError(`Cannot pair ${m} submessage(s) with ${n} section(s): expected 0, 1, or ${n}`, {
			sectionCount: n,
			submessageCount: m
		})
	}

	_addContent(
		section: AIRichSection | AIRichSection[],
		submessage: any,
		{ id, replace, insertAt }: ContentIdOptions = {}
	): this {
		this._dropSignature()

		const hasReplace = replace !== undefined && replace !== null && replace !== ''

		const hasInsertAt = insertAt !== undefined && insertAt !== null && insertAt !== ''

		if (hasReplace && hasInsertAt) {
			throw new ContentValidationError('replace and insertAt cannot be used together')
		}

		const sections = this._validateSections(section)
		const submessages = this._validateSubmessages(submessage)

		if (!sections.length) {
			throw new ContentValidationError('At least one section is required')
		}

		if (id !== undefined && id !== null && id !== '' && sections.length !== 1) {
			throw new ContentValidationError('One id can only be assigned to one node', {
				id,
				sectionCount: sections.length
			})
		}

		if (submessages.length && submessages.length !== sections.length && submessages.length !== 1) {
			throw new ContentValidationError('Section and submessage count must match')
		}

		const pairedSubmessages = sections.map((_, index) => {
			if (!submessages.length) {
				return null
			}

			return submessages.length === 1 ? (submessages[0] ?? null) : (submessages[index] ?? null)
		})

		if (id && this._idIndex.has(id) && !(hasReplace && this._resolveTarget(replace)?.id === id)) {
			throw new DuplicateIdError(id)
		}

		const newNodes = sections.map((currentSection, index) => {
			return this._makeNode(index === 0 ? id : null, currentSection, pairedSubmessages[index] ?? null)
		})

		if (hasReplace) {
			if (newNodes.length !== 1) {
				throw new ContentValidationError('replace only supports adding exactly one node')
			}

			const target = this._resolveNodeIndex(replace)

			if (!target) {
				throw new ContentValidationError('Target node could not be resolved')
			}

			const oldNode = this._nodes[target.index]
			// newNodes.length === 1 was checked above, so the node exists
			const newNode = newNodes[0]!

			if (!newNode.id && oldNode?.id) {
				newNode.id = oldNode.id
			}

			this._unregisterId(oldNode)

			this._nodes.splice(target.index, 1, newNode)

			if (newNode.id) {
				this._idIndex.set(newNode.id, newNode)
			}

			return this
		}

		if (hasInsertAt) {
			const target = this._resolveNodeIndex(insertAt)

			if (!target) {
				throw new ContentValidationError('Target node could not be resolved')
			}

			const insertIndex = target.offset < 0 ? target.index : target.index + 1

			this._nodes.splice(insertIndex, 0, ...newNodes)

			for (const node of newNodes) {
				if (node.id) {
					this._idIndex.set(node.id, node)
				}
			}

			return this
		}

		this._nodes.push(...newNodes)

		for (const node of newNodes) {
			if (node.id) {
				this._idIndex.set(node.id, node)
			}
		}

		return this
	}

	addSection(section: AIRichSection | AIRichSection[], { submessage, text, ...options }: any = {}): this {
		const paired =
			submessage !== undefined
				? submessage
				: text !== undefined
					? { messageType: 2, messageText: String(text) }
					: undefined
		return this._addContent(section, paired, options)
	}

	addSubmessage(submessage: any, { id, replace, insertAt }: ContentIdOptions = {}): this {
		const items = this._validateSubmessages(submessage)

		if (!items.length) {
			throw new ContentValidationError('At least one submessage is required')
		}

		const hasReplace = replace !== undefined && replace !== null && replace !== ''
		const hasInsertAt = insertAt !== undefined && insertAt !== null && insertAt !== ''

		if (hasReplace && hasInsertAt) {
			throw new ContentValidationError('replace and insertAt cannot be used together')
		}

		if (id !== undefined && id !== null && id !== '' && items.length !== 1) {
			throw new ContentValidationError('One id can only be assigned to one submessage', {
				id,
				submessageCount: items.length
			})
		}

		this._dropSignature()

		const newNodes = items.map((item, index) => this._makeNode(index === 0 ? id : null, null, item))

		if (hasReplace) {
			if (newNodes.length !== 1) {
				throw new ContentValidationError('replace only supports adding exactly one submessage')
			}

			const target = this._resolveNodeIndex(replace)
			const oldNode = this._nodes[target.index]
			// newNodes.length === 1 was checked above, so the node exists
			const newNode = newNodes[0]!

			if (!newNode.id && oldNode?.id) {
				newNode.id = oldNode.id
			}

			this._unregisterId(oldNode)
			this._nodes.splice(target.index, 1, newNode)

			if (newNode.id) {
				this._idIndex.set(newNode.id, newNode)
			}

			return this
		}

		if (hasInsertAt) {
			const target = this._resolveNodeIndex(insertAt)
			const insertIndex = target.offset < 0 ? target.index : target.index + 1

			this._nodes.splice(insertIndex, 0, ...newNodes)

			for (const node of newNodes) {
				if (node.id) {
					this._idIndex.set(node.id, node)
				}
			}

			return this
		}

		this._nodes.push(...newNodes)

		for (const node of newNodes) {
			if (node.id) {
				this._idIndex.set(node.id, node)
			}
		}

		return this
	}

	delete(target: string | [string, number]): this {
		this._dropSignature()

		const { index } = this._resolveNodeIndex(target)
		const [oldNode] = this._nodes.splice(index, 1)

		this._unregisterId(oldNode)

		return this
	}

	get _sections(): AIRichSection[] {
		return this._nodes.filter(n => n.section !== null).map(n => n.section as AIRichSection)
	}

	get _submessages(): AIRichSubmessage[] {
		return this._nodes.filter(n => n.submessage !== null).map(n => n.submessage as AIRichSubmessage)
	}

	get sections(): AIRichSection[] {
		return this._sections
	}

	get items(): any[] {
		return this._sections.flatMap(section => {
			const vm = section?.view_model

			if (Array.isArray(vm?.primitives)) {
				return vm.primitives
			}

			if (vm?.primitive) {
				return [vm.primitive]
			}

			return []
		})
	}
}

// Only the AIRich members of the original MessageBuilder are exported here:
// Button / ButtonV2 / Carousel live in ./builders.ts.
export const MessageBuilder = {
	VERSION,
	AIRich,
	Toolkit,
	AIRichError,
	ItemNotFoundError,
	DuplicateIdError,
	InvalidTargetError,
	ContentValidationError
}
export const MB = MessageBuilder
