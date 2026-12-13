/**
 * src/Utils/builders.ts
 *
 * Fluent message builders for Baileys 7.0.0 (TypeScript port).
 *
 * Portado desde una implementación de referencia en JavaScript de los
 * constructores de botones/flujos nativos. Solo se portó la parte de
 * constructores de mensajes; no se copió ninguna marca ni nombre del origen.
 *
 * No portado, a propósito:
 * - VerticalAlbum, GridImage, VideoGrid y A2UI: usan botForwardedMessage con
 *   un botJid de Meta AI hardcodeado; son trucos de renderizado de IA, no
 *   constructores de botones.
 * - buildAutoBuilders / getAutoBuilders: derivan builders por reflexión del
 *   proto; frágil y fuera del alcance de este puerto.
 *
 * Notas de integración (mismo PR):
 * - `prepareStickerPackMessage` se añade a ./messages.ts; aquí se asume que
 *   existe y es una función exportada.
 * - `getBizBinaryNode` vive en ./biz-node.ts, creado en este mismo PR.
 * - Las llamadas a `generateWAMessageFromContent` no llevan
 *   `waUploadToServer`: esa opción no forma parte de
 *   `MessageGenerationOptionsFromContent` y la implementación no la consume
 *   (el contenido ya viene preparado).
 */

import { randomBytes, randomUUID } from 'crypto'
import { proto } from '../../WAProto/index.js'
import type {
	AnyMediaMessageContent,
	AnyMessageContent,
	MessageGenerationOptions,
	StickerPackMessageOptions,
	WAMessage
} from '../Types'
import type { BinaryNode } from '../WABinary'
import { generateMessageIDV2 } from './generics.js'
import {
	buildLimitedTimeOffer,
	generateWAMessage,
	generateWAMessageFromContent,
	prepareStickerPackMessage,
	prepareWAMessageMedia
} from './messages.js'

// TODO: tipar con WASocket — el cliente/socket se tipa como `any` para que
// compile mientras se integra con el tipo WASocket del repo.
type SocketClient = any

/** Datos libres que acepta un builder (el contenido del mensaje en curso). */
export type BuilderData = Record<string, any>

/** Opciones habituales de los métodos build/send de los builders. */
export interface BuilderSendOptions {
	messageId?: string
	quoted?: WAMessage
	ephemeralExpiration?: number | string
	additionalNodes?: BinaryNode[]
	additionalAttributes?: Record<string, string>
	statusJidList?: string[]
	albumDelay?: number
	[key: string]: any
}

/** Un botón de flujo nativo ya resuelto (formato que entiende WhatsApp). */
export interface NativeFlowButton {
	name: string
	buttonParamsJson: string
}

/** Un botón en crudo, antes de resolverlo a flujo nativo. */
export type RawButton = Record<string, any>

// BOT_RENDERING_CONFIG_METADATA (from upstream lib/Defaults/index.js)
// Lo usaban los renderizadores de IA omitidos (ver cabecera); se conserva
// exportado por compatibilidad.
export const BOT_RENDERING_CONFIG_METADATA = {
	bloksVersioningId: '6e955f4ffe31e9c45cd7702090f9b02107f6ef04bbbae6062a2d9c9b99e03f05',
	pixelDensity: 2.75
}

const delay = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

// ─── resolveNativeFlowButtons ─────────────────────────────────────────────────
export const resolveNativeFlowButtons = (rawButtons: RawButton | RawButton[]): NativeFlowButton[] => {
	const buttons = Array.isArray(rawButtons) ? rawButtons : [rawButtons]
	return buttons.filter(Boolean).map(b => {
		if (b.name && b.buttonParamsJson !== undefined) return b as NativeFlowButton // already formatted
		const text = b.text ?? b.displayText ?? b.display_text ?? ''
		if (b.name === 'single_select' || b.sections) {
			const params = b.params ?? {}
			const sections = b.sections ?? params.sections ?? []
			return {
				name: 'single_select',
				buttonParamsJson: JSON.stringify({
					...params,
					title: b.title ?? b.buttonText ?? params.title ?? text,
					sections: sections.map((section: Record<string, any>) => ({
						title: section.title,
						rows: (section.rows ?? []).map((row: Record<string, any>) => ({
							title: row.title,
							description: row.description ?? '',
							id: row.id
						}))
					}))
				})
			}
		}

		if (b.name === 'quick_reply')
			return {
				name: 'quick_reply',
				buttonParamsJson: JSON.stringify({ ...(b.params ?? {}), display_text: text, id: b.id ?? text })
			}
		if (b.url && b.useWebview)
			return { name: 'cta_open_webview', buttonParamsJson: JSON.stringify({ display_text: text, url: b.url }) }
		if (b.url)
			return {
				name: 'cta_url',
				buttonParamsJson: JSON.stringify({ display_text: text, url: b.url, merchant_url: b.merchantUrl ?? b.url })
			}
		if (b.call)
			return { name: 'cta_call', buttonParamsJson: JSON.stringify({ display_text: text, phone_number: b.call }) }
		if (b.copy) return { name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: text, copy_code: b.copy }) }
		if (b.flow_id ?? b.flowId)
			return {
				name: 'flow',
				buttonParamsJson: JSON.stringify({
					display_text: text,
					flow_id: b.flow_id ?? b.flowId,
					flow_token: b.flow_token ?? b.flowToken ?? randomUUID()
				})
			}
		if (b.remind) return { name: 'cta_reminder', buttonParamsJson: JSON.stringify({ display_text: text, ...b.remind }) }
		if (b.cancelReminder)
			return { name: 'cta_cancel_reminder', buttonParamsJson: JSON.stringify({ display_text: text }) }
		if (b.location) return { name: 'send_location', buttonParamsJson: JSON.stringify({ display_text: text }) }
		if (b.address) return { name: 'address_message', buttonParamsJson: JSON.stringify({ display_text: text }) }
		if (b.catalog)
			return { name: 'catalog_message', buttonParamsJson: JSON.stringify({ display_text: text, ...b.catalog }) }
		if (b.reviewAndPay)
			return { name: 'review_and_pay', buttonParamsJson: JSON.stringify({ display_text: text, ...b.reviewAndPay }) }
		if (b.reviewOrder)
			return { name: 'review_order', buttonParamsJson: JSON.stringify({ display_text: text, ...b.reviewOrder }) }
		if (b.orderDetails)
			return { name: 'order_details', buttonParamsJson: JSON.stringify({ display_text: text, ...b.orderDetails }) }
		if (b.paymentStatus)
			return { name: 'payment_status', buttonParamsJson: JSON.stringify({ display_text: text, ...b.paymentStatus }) }
		if (b.transactionDetails)
			return {
				name: 'transaction_details',
				buttonParamsJson: JSON.stringify({ display_text: text, ...b.transactionDetails })
			}
		if (b.name && b.params) return { name: b.name, buttonParamsJson: JSON.stringify(b.params) }
		// default: quick_reply
		return { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: text, id: b.id ?? text }) }
	})
}

export const makeWhatsAppFlowButton = (flow: RawButton): NativeFlowButton => ({
	name: flow?.nativeFlowName || 'galaxy_message',
	buttonParamsJson: JSON.stringify({
		name: flow?.nativeFlowName || 'galaxy_message',
		flow_message_version: String(flow?.flowMessageVersion ?? '3'),
		flow_token: String(flow?.flowToken ?? randomUUID()),
		flow_id: String(flow?.flowId ?? ''),
		flow_cta: String(flow?.cta ?? 'Open'),
		flow_action: flow?.action ?? 'navigate',
		...(flow?.actionPayload ? { flow_action_payload: flow.actionPayload } : {}),
		...(flow?.metadata ? { flow_metadata: flow.metadata } : {})
	})
})

// ─── norm & helpers ───────────────────────────────────────────────────────────
export const getRandomHex = (): string => '#' + randomBytes(3).toString('hex')

export const norm = (data: any, opts: Record<string, any> = {}): Record<string, any> => {
	if (!data) return { ...opts }
	if (Array.isArray(data)) return { stickers: data, ...opts }
	if (typeof data !== 'object') return { ...opts }
	const keys = Object.keys(data)
	const base = keys.length && keys.every(k => !isNaN(Number(k))) ? { stickers: Object.values(data) } : { ...data }
	return { ...base, ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== null && v !== undefined)) }
}

export const q = (quoted?: WAMessage): { quoted?: WAMessage } => (quoted ? { quoted } : {})

// ─── BaseBuilder ──────────────────────────────────────────────────────────────
export class BaseBuilder {
	private socket: SocketClient
	private dataStore: Record<string, any> = {}

	constructor(client: SocketClient) {
		if (!client) throw new Error('Socket client is required')
		this.socket = client
	}

	from(data: any, opts: Record<string, any> = {}): this {
		this.dataStore = norm(data, opts)
		return this
	}

	get data(): Record<string, any> {
		return this.dataStore
	}

	get client(): SocketClient {
		return this.socket
	}
}

/** Constructor de un builder con sus claves de dispatch y atajos estáticos. */
export type BuilderConstructor = (new (client: SocketClient, opts?: Record<string, any>) => BaseBuilder) & {
	dispatchKeys?: string[]
	shortcuts?: Record<string, any>
}

// ─── buildDispatch & buildPlugins ─────────────────────────────────────────────
export const buildDispatch = (
	builders: BuilderConstructor[],
	handlers: Record<string, any> = {}
): Record<string, any> => ({
	...Object.fromEntries(
		builders.flatMap(B =>
			(B.dispatchKeys ?? []).map(key => [
				key,
				(sock: SocketClient, jid: string, content: Record<string, any>, opts: Record<string, any>) => {
					const safeOpts = { ...(opts ?? {}) }
					// estas claves son internas del dispatch y no deben llegar al builder
					for (const k of ['relay', 'upload', 'waUploadToServer', 'logger']) delete safeOpts[k]
					const b = new B(sock)
					const built: any = typeof (b as any).from === 'function' ? (b as any).from(content[key], safeOpts) : b
					return built.send(jid, opts)
				}
			])
		)
	),
	...handlers
})

const toFactoryName = (key: string): string => key.replace(/(?:Message|Pack|Packet)$/i, '').toLowerCase()
const toSendName = (key: string): string =>
	key.toLowerCase().startsWith('send') ? key : 'send' + key.charAt(0).toUpperCase() + key.slice(1)

export const buildPlugins = (builders: BuilderConstructor[], extra: Record<string, any> = {}): Record<string, any> => {
	const seen = new Set<string>()
	const entries: [string, any][] = []
	for (const B of builders) {
		for (const [name, factory] of Object.entries(B.shortcuts ?? {})) {
			if (!seen.has(name)) {
				seen.add(name)
				entries.push([name, factory])
			}
		}

		for (const key of B.dispatchKeys ?? []) {
			const factoryName = toFactoryName(key)
			const sendName = toSendName(key)
			if (!seen.has(factoryName)) {
				seen.add(factoryName)
				entries.push([factoryName, (sock: SocketClient) => (opts: Record<string, any>) => new B(sock, opts)])
			}

			if (!seen.has(sendName)) {
				seen.add(sendName)
				entries.push([
					sendName,
					(sock: SocketClient) =>
						(jid: string, data: any, opts: Record<string, any> = {}) =>
							(new B(sock).from(data, opts) as any).send(jid, opts)
				])
			}
		}

		const className = B.name?.toLowerCase()
		if (className && !seen.has(className)) {
			seen.add(className)
			entries.push([className, (sock: SocketClient) => (opts: Record<string, any>) => new B(sock, opts)])
		}
	}

	for (const [name, factory] of Object.entries(extra)) {
		const idx = entries.findIndex(([n]) => n === name)
		if (idx === -1) {
			seen.add(name)
			entries.push([name, factory])
		} else {
			entries[idx] = [name, factory]
		}
	}

	return Object.fromEntries(entries)
}

// ─── Handlers ─────────────────────────────────────────────────────────────────
export async function handleGroupStatus(
	sock: SocketClient,
	jid: string,
	content: Record<string, any>
): Promise<WAMessage> {
	const needsBackground = !content.image && !content.video
	// textColor no lo consume el core de Baileys 7.0.0 (solo font y
	// backgroundColor); se mantiene en las opciones por compatibilidad con el
	// origen. Las opciones van en una variable para no chocar con el chequeo
	// de propiedades en exceso del tipo MessageGenerationOptions.
	const genOptions: Record<string, any> = {
		logger: sock.logger,
		userJid: sock.user?.id,
		upload: sock.waUploadToServer,
		getUrlInfo: () => Promise.resolve(null),
		...(needsBackground && {
			font: content.font ?? Math.floor(Math.random() * 9),
			textColor: content.textColor || getRandomHex(),
			backgroundColor: content.backgroundColor || getRandomHex()
		})
	}
	const msg = await generateWAMessage(jid, content as AnyMessageContent, genOptions as MessageGenerationOptions)
	return sock.relayMessage(jid, msg.message, {
		messageId: msg.key.id,
		additionalNodes: [{ tag: 'meta', attrs: { is_group_status: 'true' }, content: undefined }]
	})
}

export async function handleStatusMention(sock: SocketClient, jid: string, d: Record<string, any>): Promise<WAMessage> {
	const userJid = sock.user?.id
	const mediaType = d.image ? 'image' : 'video'
	const media = await prepareWAMessageMedia({ [mediaType]: d.image ?? d.video } as AnyMediaMessageContent, {
		upload: sock.waUploadToServer
	})
	const statusMsg: any = await sock.relayMessage(
		'status@broadcast',
		{ ...media },
		{
			statusJidList: [d.mentions, userJid].filter(Boolean),
			additionalNodes: [
				{
					tag: 'meta',
					attrs: {},
					content: [
						{
							tag: 'mentioned_users',
							attrs: {},
							content: [{ tag: 'to', attrs: { jid: d.mentions }, content: undefined }]
						}
					]
				}
			]
		}
	)
	// El proto oficial tiene statusMentionMessage como FutureProofMessage
	// (campo 87 de IMessage) y el ProtocolMessage lleva `key`, no `messageId`.
	const mentionMsg = await generateWAMessageFromContent(
		jid,
		{
			statusMentionMessage: proto.Message.FutureProofMessage.create({
				message: {
					protocolMessage: proto.Message.ProtocolMessage.create({
						key: { id: statusMsg?.key?.id ?? generateMessageIDV2(), remoteJid: 'status@broadcast', fromMe: true },
						type: proto.Message.ProtocolMessage.Type.STATUS_MENTION_MESSAGE
					})
				}
			})
		},
		{ userJid }
	)
	return sock.relayMessage(jid, mentionMsg.message, {
		messageId: mentionMsg.key.id,
		additionalNodes: [{ tag: 'meta', attrs: { is_status_mention: 'true' }, content: undefined }]
	})
}

export async function handlePollResult(sock: SocketClient, jid: string, p: Record<string, any>): Promise<WAMessage> {
	const msg = await generateWAMessageFromContent(
		jid,
		{
			pollResultSnapshotMessage: proto.Message.PollResultSnapshotMessage.create({
				name: p.name,
				pollVotes: (p.pollVotes ?? []).map((v: Record<string, any>) =>
					proto.Message.PollResultSnapshotMessage.PollVote.create({
						optionName: v.optionName,
						optionVoteCount: v.optionVoteCount ?? 0
					})
				),
				contextInfo: proto.ContextInfo.create({ isForwarded: true, forwardingScore: 1 })
			})
		},
		{ userJid: sock.user?.id }
	)
	await sock.relayMessage(jid, msg.message, { messageId: msg.key.id })
	return msg
}

export async function handleNativeFlow(
	sock: SocketClient,
	jid: string,
	content: Record<string, any>,
	opts: Record<string, any> = {}
): Promise<any> {
	const rawButtons = content.nativeFlow ?? content.interactiveButtons ?? content.buttons ?? []
	const resolved = resolveNativeFlowButtons(rawButtons)
	const offer =
		content.offer ??
		(content.offerText
			? {
					text: content.offerText,
					url: content.offerUrl || '',
					copyCode: content.offerCode || '',
					expirationTime: content.offerExpiration ?? 0
				}
			: undefined)
	const messageParams: Record<string, any> = {}
	if (content.optionText) {
		messageParams.bottom_sheet = {
			in_thread_buttons_limit: 1,
			divider_indices: Array.from({ length: resolved.length }, (_, i) => i),
			list_title: content.optionTitle || content.optionText,
			button_title: content.optionText
		}
	}

	if (content.interactiveAsTemplate) {
		const rest = { ...content }
		for (const key of [
			'nativeFlow',
			'interactiveButtons',
			'buttons',
			'offer',
			'offerText',
			'offerUrl',
			'offerCode',
			'offerExpiration',
			'optionText',
			'optionTitle',
			'interactiveAsTemplate'
		]) {
			delete rest[key]
		}

		return sock.sendMessage(
			jid,
			{
				...rest,
				templateButtons: resolved.map(b => {
					const p = JSON.parse(b.buttonParamsJson ?? '{}')
					return b.name === 'cta_url'
						? { text: p.display_text, url: p.url }
						: b.name === 'cta_call'
							? { text: p.display_text, call: p.phone_number }
							: { text: p.display_text, id: p.id }
				})
			},
			opts
		)
	}

	// sendMessage no tiene rama de nivel superior para nativeFlow: el
	// contenido válido es { interactive: { header, body, footer, offer,
	// nativeFlow } }, que es lo que se construye aquí.
	const header =
		content.header ??
		(content.image || content.video || content.document || content.title || content.subtitle
			? {
					title: content.title,
					subtitle: content.subtitle,
					...(content.image ? { image: content.image } : {}),
					...(content.video ? { video: content.video } : {}),
					...(content.document
						? { document: content.document, mimetype: content.mimetype, fileName: content.fileName }
						: {})
				}
			: undefined)
	return sock.sendMessage(
		jid,
		{
			interactive: {
				...(header ? { header } : {}),
				body: content.body ?? content.text ?? '',
				footer: content.footer,
				...(offer ? { offer } : {}),
				nativeFlow: {
					buttons: resolved,
					...(Object.keys(messageParams).length ? { messageParamsJson: JSON.stringify(messageParams) } : {})
				}
			},
			...(content.contextInfo ? { contextInfo: content.contextInfo } : {}),
			...(content.externalAdReply ? { externalAdReply: content.externalAdReply } : {}),
			...(content.mentions ? { mentions: content.mentions } : {})
		},
		opts
	)
}

// ─── Primitive & handler shortcuts ────────────────────────────────────────────
export const PRIMITIVE_SHORTCUTS: Record<string, (sock: SocketClient) => (...args: any[]) => any> = {
	sendText:
		sock =>
		(jid, text, opts = {}) =>
			sock.sendMessage(jid, { text }, opts),
	sendImage:
		sock =>
		(jid, image, caption = '', opts = {}) =>
			sock.sendMessage(jid, { image, caption }, opts),
	sendVideo:
		sock =>
		(jid, video, caption = '', opts = {}) =>
			sock.sendMessage(jid, { video, caption }, opts),
	sendDocument:
		sock =>
		(jid, document, caption = '', opts = {}) =>
			sock.sendMessage(jid, { document, caption }, opts),
	sendAudio:
		sock =>
		(jid, audio, opts = {}) =>
			sock.sendMessage(jid, { audio, ptt: opts.ptt ?? false, ...opts }, opts),
	sendSticker:
		sock =>
		(jid, sticker, opts = {}) =>
			sock.sendMessage(jid, { sticker }, opts),
	sendLocation:
		sock =>
		(jid, location, opts = {}) =>
			sock.sendMessage(jid, { location }, opts),
	sendContact:
		sock =>
		(jid, contact, opts = {}) =>
			sock.sendMessage(jid, { contacts: { displayName: contact.name ?? '', contacts: [contact] } }, opts),
	sendReaction:
		sock =>
		(jid, key, emoji, opts = {}) =>
			sock.sendMessage(jid, { react: { text: emoji, key } }, opts),
	sendForward:
		sock =>
		(jid, message, opts = {}) =>
			sock.sendMessage(jid, { forward: message, force: opts.force }, opts)
}

export const HANDLER_SHORTCUTS: Record<string, (sock: SocketClient, config?: any) => (...args: any[]) => any> = {
	sendStatusMentionMessage: sock => (jid, data) => handleStatusMention(sock, jid, norm(data)),
	sendStatusMentions: sock => (jid, data) => handleStatusMention(sock, jid, norm(data)),
	sendPollResultMessage: sock => (jid, data) => handlePollResult(sock, jid, norm(data)),
	sendGroupStatusMessage: sock => (jid, content) => handleGroupStatus(sock, jid, norm(content)),
	sendNativeFlow:
		sock =>
		(jid, content, opts = {}) =>
			handleNativeFlow(sock, jid, norm(content), opts)
}

// ─── Button ───────────────────────────────────────────────────────────────────
export class Button {
	private client: SocketClient
	private buttons: any[] = []
	private header: Record<string, any> = {}
	private body = ''
	private footer = ''
	private title = ''
	private subtitle = ''
	private params: Record<string, any> = {}
	private mode: 'native' | 'legacy' | 'template' = 'native'

	constructor(client: SocketClient, opts: { mode?: 'native' | 'legacy' | 'template' } = {}) {
		if (!client) throw new Error('Socket client is required')
		this.client = client
		if (opts.mode) this.mode = opts.mode
	}

	setTitle(t: string): this {
		this.title = t
		return this
	}
	setSubtitle(s: string): this {
		this.subtitle = s
		return this
	}
	setBody(t: string): this {
		this.body = t
		return this
	}
	setFooter(t: string): this {
		this.footer = t
		return this
	}
	private resolveLocation(lat: any, lon: any, name: any, opts: Record<string, any> = {}): Record<string, any> {
		const o =
			typeof lat === 'object' && lat !== null
				? lat
				: typeof lat === 'string' && lon === undefined
					? { title: lat, ...opts }
					: { lat, lon, name, ...opts }
		return {
			locationMessage: {
				degreesLatitude: o.lat ?? o.latitude ?? 0,
				degreesLongitude: o.lon ?? o.longitude ?? 0,
				...((o.name ?? o.title) ? { name: o.name ?? o.title } : {}),
				...(o.address !== null && o.address !== undefined ? { address: o.address } : {})
			}
		}
	}
	setLocation(lat: any, lon?: any, name?: string, opts: Record<string, any> = {}): this {
		if (typeof lon === 'object' && lon !== null) {
			opts = lon
			lon = undefined
		}

		this.header = this.resolveLocation(lat, lon, name, opts)
		return this
	}
	setLocationHeader(lat: any, lon?: any, name?: string, opts: Record<string, any> = {}): this {
		if (typeof lon === 'object' && lon !== null) {
			opts = lon
			lon = undefined
		}

		this.header = {
			_headerType: proto.Message.ButtonsMessage?.HeaderType?.LOCATION,
			...this.resolveLocation(lat, lon, name, opts)
		}
		return this
	}
	setImage(url: string, opts: Record<string, any> = {}): this {
		this.header = { _headerType: proto.Message.ButtonsMessage?.HeaderType?.IMAGE, imageMessage: { url, ...opts } }
		return this
	}
	setVideo(url: string, opts: Record<string, any> = {}): this {
		this.header = { _headerType: proto.Message.ButtonsMessage?.HeaderType?.VIDEO, videoMessage: { url, ...opts } }
		return this
	}
	setDocument(url: string, fileName = 'file', opts: Record<string, any> = {}): this {
		this.header = {
			_headerType: proto.Message.ButtonsMessage?.HeaderType?.DOCUMENT,
			documentMessage: { url, fileName, ...opts }
		}
		return this
	}
	setText(text: string): this {
		this.header = { _headerType: proto.Message.ButtonsMessage?.HeaderType?.TEXT, text }
		return this
	}
	setParams(p: Record<string, any>): this {
		this.params = p
		return this
	}
	setLimitedTimeOffer(
		offer:
			| number
			| {
					text?: string
					url?: string
					copyCode?: string
					copy_code?: string
					expirationTime?: number
					expiration_time?: number
					expiration_time_ms?: number
			  }
	): this {
		// el cliente espera expiration_time en segundos; la forma anterior
		// guardaba expiration_time_ms, que no dibuja el bloque de oferta
		this.params.limited_time_offer = buildLimitedTimeOffer(
			typeof offer === 'number' ? { expirationTime: offer } : offer
		)
		return this
	}
	setBottomSheet(opts: Record<string, any> = {}): this {
		this.params.bottom_sheet = opts
		return this
	}
	private addNative(name: string, params: Record<string, any>): this {
		this.mode = 'native'
		this.buttons.push({ name, buttonParamsJson: JSON.stringify(params) })
		return this
	}
	reply(text: string, id?: string): this {
		return this.addNative('quick_reply', { display_text: text, id })
	}
	url(text: string, url: string, merchantUrl?: string): this {
		return this.addNative('cta_url', { display_text: text, url, merchant_url: merchantUrl ?? url })
	}
	call(text: string, phone: string): this {
		return this.addNative('cta_call', { display_text: text, phone_number: phone })
	}
	copy(text: string, code: string): this {
		return this.addNative('cta_copy', { display_text: text, copy_code: code })
	}
	openWebview(text: string, url: string, opts: Record<string, any> = {}): this {
		return this.addNative('cta_open_webview', { display_text: text, url, ...opts })
	}
	catalog(text: string, opts: Record<string, any> = {}): this {
		return this.addNative('catalog', { display_text: text, ...opts })
	}
	flow(text: string, flowId: string, opts: Record<string, any> = {}): this {
		return this.addNative('flow', {
			display_text: text,
			flow_id: flowId,
			flow_token: opts.token ?? randomUUID(),
			...opts
		})
	}
	remind(text: string, opts: Record<string, any> = {}): this {
		return this.addNative('cta_reminder', { display_text: text, ...opts })
	}
	cancelReminder(text: string, opts: Record<string, any> = {}): this {
		return this.addNative('cta_cancel_reminder', { display_text: text, ...opts })
	}
	address(text: string, opts: Record<string, any> = {}): this {
		return this.addNative('address', { display_text: text, ...opts })
	}
	sendLocation(text: string): this {
		return this.addNative('send_location', { display_text: text })
	}
	reviewAndPay(text: string, opts: Record<string, any> = {}): this {
		return this.addNative('review_and_pay', { display_text: text, ...opts })
	}
	reviewOrder(text: string, opts: Record<string, any> = {}): this {
		return this.addNative('review_order', { display_text: text, ...opts })
	}
	orderDetails(text: string, opts: Record<string, any> = {}): this {
		return this.addNative('order_details', { display_text: text, ...opts })
	}
	paymentStatus(text: string, opts: Record<string, any> = {}): this {
		return this.addNative('payment_status', { display_text: text, ...opts })
	}
	transactionDetails(text: string, opts: Record<string, any> = {}): this {
		return this.addNative('transaction_details', { display_text: text, ...opts })
	}
	select(title: string, sections: any[]): this {
		return this.addNative('single_select', { title, sections })
	}

	legacyButton(text: string, id: string): this {
		this.mode = 'legacy'
		this.buttons.push({ buttonId: id, buttonText: { displayText: text }, type: 1 })
		return this
	}
	templateReply(text: string, id: string): this {
		this.mode = 'template'
		this.buttons.push({ quickReplyButton: { displayText: text, id } })
		return this
	}
	templateUrl(text: string, url: string): this {
		this.mode = 'template'
		this.buttons.push({ urlButton: { displayText: text, url } })
		return this
	}
	templateCall(text: string, phone: string): this {
		this.mode = 'template'
		this.buttons.push({ callButton: { displayText: text, phoneNumber: phone } })
		return this
	}

	toCard(): Record<string, any> {
		return {
			header: this.header,
			body: { text: this.body },
			footer: this.footer ? { text: this.footer } : undefined,
			nativeFlowMessage: {
				buttons: this.buttons,
				...(Object.keys(this.params).length ? { messageParamsJson: JSON.stringify(this.params) } : {}),
				messageVersion: 1
			}
		}
	}

	async build(jid: string, opts: BuilderSendOptions = {}): Promise<WAMessage> {
		const messageId = opts.messageId ?? generateMessageIDV2()
		const userJid = this.client.user?.id
		if (this.mode === 'legacy') {
			const { _headerType, ...header } = this.header
			const headerType = _headerType ?? (Object.keys(header).length ? 1 : 0)
			return await generateWAMessageFromContent(
				jid,
				{
					buttonsMessage: {
						...header,
						contentText: this.body,
						...(this.footer ? { footerText: this.footer } : {}),
						buttons: this.buttons,
						headerType
					}
				},
				{ userJid, messageId }
			)
		}

		if (this.mode === 'template') {
			return await generateWAMessageFromContent(
				jid,
				{
					templateMessage: {
						hydratedTemplate: {
							hydratedContentText: this.body,
							...(this.footer ? { hydratedFooterText: this.footer } : {}),
							hydratedButtons: this.buttons
						}
					}
				},
				{ userJid, messageId }
			)
		}

		const isSingleSelect = this.buttons.length === 1 && this.buttons[0].name === 'single_select'
		// listMessage no puede llevar header de media, subtítulo ni params
		// (oferta/bottom_sheet): degradar solo cuando no se pierde nada
		const headerHasMedia = !!(
			this.header.imageMessage ||
			this.header.videoMessage ||
			this.header.documentMessage ||
			this.header.locationMessage
		)
		const canDegradeToList = isSingleSelect && !headerHasMedia && !this.subtitle && !Object.keys(this.params).length
		if (canDegradeToList) {
			const params = JSON.parse(this.buttons[0].buttonParamsJson)
			return await generateWAMessageFromContent(
				jid,
				{
					listMessage: {
						title: this.title,
						description: this.body,
						...(this.footer ? { footerText: this.footer } : {}),
						buttonText: params.title ?? 'Select',
						listType: 1,
						sections: params.sections ?? []
					}
				},
				{ userJid, messageId }
			)
		}

		const hasMedia = !!(this.header.imageMessage || this.header.videoMessage || this.header.documentMessage)
		const headerFields = { ...this.header }
		delete headerFields._headerType
		const hasHeader = Object.keys(headerFields).length || this.title || this.subtitle
		const interactiveHeader: Record<string, any> | undefined = hasHeader
			? {
					...(this.title ? { title: this.title } : {}),
					...(this.subtitle ? { subtitle: this.subtitle } : {}),
					hasMediaAttachment: hasMedia,
					...headerFields
				}
			: undefined
		const nativeFlow = proto.Message.InteractiveMessage?.NativeFlowMessage?.create({
			buttons: resolveNativeFlowButtons(this.buttons),
			...(Object.keys(this.params).length ? { messageParamsJson: JSON.stringify(this.params) } : {}),
			messageVersion: 1
		}) ?? {
			buttons: resolveNativeFlowButtons(this.buttons),
			...(Object.keys(this.params).length ? { messageParamsJson: JSON.stringify(this.params) } : {}),
			messageVersion: 1
		}
		return await generateWAMessageFromContent(
			jid,
			{
				interactiveMessage: {
					...(interactiveHeader ? { header: interactiveHeader } : {}),
					body: { text: this.body },
					footer: this.footer ? { text: this.footer } : undefined,
					nativeFlowMessage: nativeFlow
				}
			},
			{ userJid, messageId, quoted: opts.quoted, ephemeralExpiration: opts.ephemeralExpiration }
		)
	}

	async send(jid: string, opts: BuilderSendOptions = {}): Promise<WAMessage> {
		const msg = await this.build(jid, opts)
		await this.client.relayMessage(jid, msg.message, {
			messageId: msg.key.id,
			...(opts.additionalAttributes ? { additionalAttributes: opts.additionalAttributes } : {}),
			...(opts.statusJidList ? { statusJidList: opts.statusJidList } : {}),
			additionalNodes: opts.additionalNodes || []
		})
		return msg
	}
}

// ─── Interactive ──────────────────────────────────────────────────────────────
export class Interactive extends BaseBuilder {
	static dispatchKeys = ['interactiveMessage']
	static shortcuts = {
		sendInteractiveMessage: (sock: SocketClient) => (jid: string, data: any, quoted?: WAMessage) =>
			new Interactive(sock).from(data).send(jid, q(quoted)),
		sendProductMessage: (sock: SocketClient) => (jid: string, data: any, quoted?: WAMessage) =>
			new Interactive(sock).from(data, { __product: true }).send(jid, q(quoted))
	}

	async send(jid: string, opts: BuilderSendOptions = {}): Promise<WAMessage> {
		const i = this.data
		const userJid = this.client.user?.id
		const upload = this.client.waUploadToServer
		let media: any = null
		if (i.thumbnail) media = await prepareWAMessageMedia({ image: { url: i.thumbnail } }, { upload })
		else if (i.image) media = await prepareWAMessageMedia({ image: i.image }, { upload })
		else if (i.video) media = await prepareWAMessageMedia({ video: i.video }, { upload })
		else if (i.document)
			media = await prepareWAMessageMedia(
				{ document: i.document, mimetype: i.mimetype ?? 'application/octet-stream' },
				{ upload }
			)
		const bodyText = i.body?.text ?? i.title ?? ''
		const footerText = typeof i.footer === 'string' ? i.footer : (i.footer?.text ?? '')
		const headerTitle = typeof i.header === 'string' ? i.header : (i.header?.title ?? '')
		let nativeFlow: Record<string, any> | null = null
		if (i.buttons?.length || i.nativeFlowMessage) {
			const nfm = i.nativeFlowMessage ?? {}
			const rawButtons = i.buttons ?? nfm.buttons ?? []
			nativeFlow = {
				buttons: resolveNativeFlowButtons(rawButtons),
				...(nfm.messageParamsJson ? { messageParamsJson: nfm.messageParamsJson } : {}),
				messageVersion: nfm.messageVersion ?? 1
			}
		}

		const headerMedia: Record<string, any> = {}
		if (media?.imageMessage) headerMedia.imageMessage = media.imageMessage
		if (media?.videoMessage) headerMedia.videoMessage = media.videoMessage
		if (media?.documentMessage) headerMedia.documentMessage = media.documentMessage
		const interactive: Record<string, any> = {
			...i,
			body: typeof i.body === 'object' ? i.body : { text: bodyText },
			footer: typeof i.footer === 'object' ? i.footer : footerText ? { text: footerText } : undefined,
			header:
				typeof i.header === 'object' && !media
					? {
							title: headerTitle,
							hasMediaAttachment: !!(
								i.header.imageMessage ||
								i.header.videoMessage ||
								i.header.documentMessage ||
								i.header.hasMediaAttachment
							),
							...i.header
						}
					: { title: headerTitle, hasMediaAttachment: !!media, ...headerMedia },
			...(nativeFlow ? { nativeFlowMessage: nativeFlow } : {})
		}
		delete interactive.buttons
		delete interactive.image
		delete interactive.video
		delete interactive.document
		delete interactive.thumbnail
		if (i.contextInfo) interactive.contextInfo = i.contextInfo
		const msg = await generateWAMessageFromContent(
			jid,
			{ interactiveMessage: interactive },
			{ userJid, quoted: opts.quoted, ephemeralExpiration: opts.ephemeralExpiration }
		)
		await this.client.relayMessage(jid, msg.message, {
			messageId: msg.key.id,
			...(opts.additionalAttributes ? { additionalAttributes: opts.additionalAttributes } : {}),
			...(opts.statusJidList ? { statusJidList: opts.statusJidList } : {}),
			additionalNodes: opts.additionalNodes || []
		})
		return msg
	}
}

// ─── Carousel ─────────────────────────────────────────────────────────────────
export class Carousel extends BaseBuilder {
	private cards: Record<string, any>[] = []
	private caption = ''
	private footer = ''
	private cardType = 'HSCROLL_CARDS'
	private static readonly PLACEHOLDER = 'https://placehold.co/600x400/000000/ffffff?text=No+Image'

	static dispatchKeys = ['carouselMessage']
	static shortcuts = {
		sendCarouselMessage: (sock: SocketClient) => (jid: string, data: any, quoted?: WAMessage) => {
			const d = norm(data)
			const c = new Carousel(sock)
			if (d.caption) c.setCaption(d.caption)
			if (d.footer) c.setFooter(d.footer)
			;(d.cards ?? []).forEach((card: Record<string, any>) => {
				const resolved = card.nativeFlow
					? {
							...card,
							nativeFlow: undefined,
							nativeFlowMessage: {
								buttons: resolveNativeFlowButtons(Array.isArray(card.nativeFlow) ? card.nativeFlow : [card.nativeFlow]),
								messageVersion: 1
							}
						}
					: card
				c.card(resolved)
			})
			return c.send(jid, q(quoted))
		}
	}

	constructor(client: SocketClient) {
		super(client)
	}

	from(data: any, opts: Record<string, any> = {}): this {
		const d = norm(data, opts)
		if (d.caption) this.setCaption(d.caption)
		if (d.footer) this.setFooter(d.footer)
		if (d.cardType) this.setCardType(d.cardType)
		;(d.cards ?? []).forEach((card: Record<string, any>) => {
			const resolved = card.nativeFlow
				? {
						...card,
						nativeFlow: undefined,
						nativeFlowMessage: {
							buttons: resolveNativeFlowButtons(Array.isArray(card.nativeFlow) ? card.nativeFlow : [card.nativeFlow]),
							messageVersion: 1
						}
					}
				: card
			this.card(resolved)
		})
		return this
	}

	setCaption(t: string): this {
		this.caption = t
		return this
	}
	setFooter(t: string): this {
		this.footer = t
		return this
	}
	setCardType(t: string): this {
		this.cardType = t
		return this
	}
	card(b: Button | Record<string, any>): this {
		if (b instanceof Button) {
			this.cards.push(b.toCard())
		} else if (
			(b.text || b.url || b.id) &&
			!b.image &&
			!b.video &&
			!b.header &&
			!b.nativeFlow &&
			!b.nativeFlowMessage
		) {
			this.cards.push(new Button(this.client).reply(b.text ?? '', b.id ?? '').toCard())
		} else {
			this.cards.push(b)
		}

		return this
	}

	async send(jid: string, opts: BuilderSendOptions = {}): Promise<WAMessage> {
		if (this.cards.length < 2) throw new Error('Carousel requires at least 2 cards')
		if (this.cards.length > 10) throw new Error('Carousel max 10 cards')
		const upload = this.client.waUploadToServer
		const resolvedCards: any[] = await Promise.all(
			this.cards.map(async c => {
				let header = c.header
				if (!header?.imageMessage && !header?.videoMessage && !header?.productMessage) {
					if (c.image || c.video) {
						const media = await prepareWAMessageMedia(c.image ? { image: c.image } : { video: c.video }, { upload })
						header = { title: c.title ?? '', subtitle: c.subtitle ?? '', hasMediaAttachment: true, ...media }
					} else {
						const media = await prepareWAMessageMedia({ image: { url: Carousel.PLACEHOLDER } }, { upload })
						header = { title: c.title ?? header?.title ?? '', hasMediaAttachment: true, ...header, ...media }
					}
				}

				const rawBtns =
					c.nativeFlowMessage?.buttons ??
					(c.nativeFlow ? (Array.isArray(c.nativeFlow) ? c.nativeFlow : [c.nativeFlow]) : [])
				const cardFooterText = typeof c.footer === 'string' ? c.footer : (c.footer?.text ?? '')
				return {
					header: { title: header?.title ?? '', hasMediaAttachment: header?.hasMediaAttachment ?? false, ...header },
					body: { text: c.body?.text ?? c.caption ?? c.text ?? '' },
					footer: cardFooterText ? { text: cardFooterText } : undefined,
					nativeFlowMessage: { buttons: resolveNativeFlowButtons(rawBtns), messageVersion: 1 }
				}
			})
		)
		const msg = await generateWAMessageFromContent(
			jid,
			{
				interactiveMessage: {
					header: { hasMediaAttachment: false },
					body: { text: this.caption },
					footer: this.footer ? { text: this.footer } : undefined,
					carouselMessage: {
						cards: resolvedCards,
						messageVersion: 1,
						carouselCardType: this.cardType === 'ALBUM_IMAGE' ? 2 : 1
					}
				}
			},
			{ userJid: this.client.user?.id, quoted: opts.quoted, ephemeralExpiration: opts.ephemeralExpiration }
		)
		await this.client.relayMessage(jid, msg.message, {
			messageId: msg.key.id,
			...(opts.additionalAttributes ? { additionalAttributes: opts.additionalAttributes } : {}),
			...(opts.statusJidList ? { statusJidList: opts.statusJidList } : {}),
			additionalNodes: opts.additionalNodes || []
		})
		return msg
	}
}

// ─── Album ────────────────────────────────────────────────────────────────────
export class Album extends BaseBuilder {
	private items: any[] = []
	private delayMs = 1500

	static dispatchKeys = ['albumMessage']
	static shortcuts = {
		sendAlbumMessage:
			(sock: SocketClient) =>
			(jid: string, items: any, quoted?: WAMessage, opts: Record<string, any> = {}) =>
				sock.sendMessage(jid, { albumMessage: items }, { ...q(quoted), ...opts })
	}

	image(urlOrBuffer: string | Buffer, caption = ''): this {
		this.items.push({ image: typeof urlOrBuffer === 'string' ? { url: urlOrBuffer } : urlOrBuffer, caption })
		return this
	}
	video(urlOrBuffer: string | Buffer, caption = ''): this {
		this.items.push({ video: typeof urlOrBuffer === 'string' ? { url: urlOrBuffer } : urlOrBuffer, caption })
		return this
	}
	add(items: any[]): this {
		items.forEach(item => this.items.push(item))
		return this
	}
	setDelay(ms: number): this {
		this.delayMs = ms
		return this
	}

	async send(jid: string, opts: BuilderSendOptions = {}): Promise<WAMessage> {
		const items: any[] = this.data.albumMessage
			? Array.isArray(this.data.albumMessage)
				? this.data.albumMessage
				: [this.data.albumMessage]
			: this.items
		if (items.length < 2) throw new Error('Album requires at least 2 items')
		const userJid = this.client.user?.id
		const album = await generateWAMessageFromContent(
			jid,
			{
				messageContextInfo: { messageSecret: randomBytes(32) },
				albumMessage: {
					expectedImageCount: items.filter(a => a.image).length,
					expectedVideoCount: items.filter(a => a.video).length
				}
			},
			{ userJid, messageId: generateMessageIDV2() }
		)
		await this.client.relayMessage(jid, album.message, { messageId: album.key.id })
		for (const item of items) {
			const img = await generateWAMessage(jid, item, { upload: this.client.waUploadToServer, userJid })
			img.message!.messageContextInfo = {
				messageSecret: randomBytes(32),
				messageAssociation: { associationType: 1, parentMessageKey: album.key }
			}
			await this.client.relayMessage(jid, img.message, { messageId: img.key.id })
			await delay(opts.albumDelay ?? this.delayMs)
		}

		return album
	}
}

// ─── Poll ─────────────────────────────────────────────────────────────────────
export class Poll extends BaseBuilder {
	private pollData: Record<string, any> = {
		name: '',
		values: [],
		selectableOptionsCount: 1,
		toAnnouncementGroup: false,
		hideVoter: false
	}

	static shortcuts = {
		sendPoll:
			(sock: SocketClient) =>
			(jid: string, name: string, values: string[], multiSelect = false, opts: Record<string, any> = {}) =>
				sock.sendMessage(jid, { poll: { name, values, selectableOptionsCount: multiSelect ? 0 : 1 } }, opts)
	}

	name(n: string): this {
		this.pollData.name = n
		return this
	}
	options(o: string[]): this {
		this.pollData.values = o
		return this
	}
	addOption(o: string): this {
		this.pollData.values.push(o)
		return this
	}
	multiSelect(max = 0): this {
		this.pollData.selectableOptionsCount = max
		return this
	}
	quiz(ans: string): this {
		this.pollData.pollType = 1
		this.pollData.correctAnswer = ans
		return this
	}
	setEndTime(t: number): this {
		this.pollData.endTime = t
		return this
	}

	async send(jid: string, opts: BuilderSendOptions = {}): Promise<any> {
		if (!this.pollData.name) throw new Error('Poll name is required')
		if (this.pollData.values.length < 2) throw new Error('Poll requires at least 2 options')
		return this.client.sendMessage(jid, { poll: this.pollData }, opts)
	}
}

// ─── Payment ──────────────────────────────────────────────────────────────────
export class Payment extends BaseBuilder {
	static dispatchKeys = ['requestPaymentMessage']
	static shortcuts = {
		sendPaymentMessage: (sock: SocketClient) => (jid: string, data: any, quoted?: WAMessage) =>
			new Payment(sock).from(data).send(jid, q(quoted))
	}

	async send(jid: string, opts: BuilderSendOptions = {}): Promise<WAMessage> {
		const d = this.data
		const currency = d.currency ?? 'USD'
		const amount = d.amount ?? 0
		const ctx: Record<string, any> = opts.quoted
			? { stanzaId: opts.quoted.key?.id, participant: opts.quoted.key?.participant, quotedMessage: opts.quoted.message }
			: {}
		const notes = d.note ? { extendedTextMessage: { text: d.note, contextInfo: ctx } } : {}
		const msg = await generateWAMessageFromContent(
			jid,
			{
				requestPaymentMessage: {
					expiryTimestamp: d.expiry ?? 0,
					amount1000: amount,
					currencyCodeIso4217: currency,
					requestFrom: d.from ?? '0@s.whatsapp.net',
					noteMessage: notes,
					amount: { value: amount, offset: 1000, currencyCode: currency }
				}
			},
			{ userJid: this.client.user?.id }
		)
		await this.client.relayMessage(jid, msg.message, {
			messageId: msg.key.id,
			additionalNodes: opts.additionalNodes || []
		})
		return msg
	}
}

// ─── Order ────────────────────────────────────────────────────────────────────
export class Order extends BaseBuilder {
	static dispatchKeys = ['orderMessage']
	static shortcuts = {
		sendOrderMessage: (sock: SocketClient) => (jid: string, data: any, quoted?: WAMessage) =>
			new Order(sock).from(data).send(jid, q(quoted))
	}

	async send(jid: string, opts: BuilderSendOptions = {}): Promise<WAMessage> {
		const o = this.data
		const userJid = this.client.user?.id
		const cleanJid = (id?: string | null): string | null => {
			if (!id) return null
			const user = id.split(':')[0] ?? ''
			return user.includes('@') ? user : `${user}@s.whatsapp.net`
		}

		const seller = cleanJid(o.sellerJid) ?? cleanJid(userJid) ?? cleanJid(jid) ?? '0@s.whatsapp.net'
		const msg = await generateWAMessageFromContent(
			jid,
			{
				orderMessage: {
					// Valores neutros: el origen usaba un orderId con su marca y
					// un token con su nombre; aquí el prefijo es genérico y el
					// token por defecto queda vacío.
					orderId: o.orderId ?? `baileys${Date.now()}`,
					itemCount: o.itemCount ?? 0,
					status: o.status ?? 1,
					surface: o.surface ?? 1,
					message: o.message,
					orderTitle: o.orderTitle,
					sellerJid: seller,
					token: o.token ?? '',
					totalAmount1000: o.totalAmount1000 ?? 0,
					totalCurrencyCode: o.totalCurrencyCode ?? 'USD',
					messageVersion: o.messageVersion ?? 2,
					...(o.contextInfo ? { contextInfo: o.contextInfo } : {})
				}
			},
			{ userJid, quoted: opts.quoted }
		)
		await this.client.relayMessage(jid, msg.message, {
			messageId: msg.key.id,
			additionalNodes: opts.additionalNodes || []
		})
		return msg
	}
}

// ─── Event ────────────────────────────────────────────────────────────────────
export class EventBuilder extends BaseBuilder {
	static dispatchKeys = ['eventMessage']
	static shortcuts = {
		sendEventMessage: (sock: SocketClient) => (jid: string, data: any, quoted?: WAMessage) =>
			new EventBuilder(sock).from(data).send(jid, q(quoted))
	}

	setName(n: string): this {
		this.data.name = n
		return this
	}
	setDescription(d: string): this {
		this.data.description = d
		return this
	}
	setLocation(l: any): this {
		this.data.location = l
		return this
	}
	setJoinLink(l: string): this {
		this.data.joinLink = l
		return this
	}
	setStartTime(t: Date | string | number): this {
		this.data.startDate = t instanceof Date ? t : new Date(t)
		return this
	}
	setEndTime(t: Date | string | number): this {
		this.data.endDate = t instanceof Date ? t : new Date(t)
		return this
	}
	setCanceled(v = true): this {
		this.data.isCanceled = v
		return this
	}
	setReminder(sec: number): this {
		this.data.hasReminder = true
		this.data.reminderOffsetSec = sec
		return this
	}

	async send(jid: string, opts: BuilderSendOptions = {}): Promise<WAMessage> {
		const e = this.data
		if (!e.name) throw new Error('Event name is required')
		const startDate = e.startDate instanceof Date ? e.startDate : new Date(e.startDate ?? Date.now())
		const endDate = e.endDate ? (e.endDate instanceof Date ? e.endDate : new Date(e.endDate)) : null
		const msg = await generateWAMessageFromContent(
			jid,
			{
				messageContextInfo: { messageSecret: e.messageSecret || randomBytes(32) },
				eventMessage: {
					isCanceled: e.isCanceled ?? false,
					name: e.name,
					description: e.description ?? '',
					location: e.location ?? { degreesLatitude: 0, degreesLongitude: 0, name: 'Location' },
					joinLink: e.joinLink ?? '',
					startTime: Math.floor(startDate.getTime() / 1000),
					endTime: endDate ? Math.floor(endDate.getTime() / 1000) : undefined,
					extraGuestsAllowed: e.extraGuestsAllowed !== false,
					isScheduleCall: e.isScheduleCall ?? false,
					hasReminder: e.hasReminder ?? false,
					reminderOffsetSec: e.reminderOffsetSec ?? 0
				}
			},
			{ userJid: this.client.user?.id, quoted: opts.quoted }
		)
		await this.client.relayMessage(jid, msg.message, {
			messageId: msg.key.id,
			additionalNodes: [{ tag: 'meta', attrs: { event_type: 'creation' } }, ...(opts.additionalNodes || [])]
		})
		return msg
	}
}

// ─── StickerPack ──────────────────────────────────────────────────────────────
export class StickerPack extends BaseBuilder {
	static dispatchKeys = ['stickerPack', 'stickerPackMessage']
	static shortcuts = {
		stickerPackMessage:
			(sock: SocketClient) =>
			(jid: string, data: any, opts: Record<string, any> = {}) =>
				new StickerPack(sock)
					.from(data, { name: opts.packName, publisher: opts.packPublisher })
					.send(jid, q(opts.quoted))
	}

	setStickers(s: any): this {
		this.data.stickers = s
		return this
	}

	async send(jid: string, opts: BuilderSendOptions = {}): Promise<WAMessage | undefined> {
		const userJid = this.client.user?.id
		const { quoted, ...passOpts } = opts
		// prepareStickerPackMessage se añade a ./messages.ts en este mismo PR;
		// su tipo de retorno aún no está fijado, por eso el resultado es `any`.
		const result: any = await prepareStickerPackMessage(
			this.data as StickerPackMessageOptions,
			{ upload: this.client.waUploadToServer, logger: this.client.logger, ...passOpts } as any
		)
		if (result?.isBatched) {
			let last: WAMessage | undefined
			for (let i = 0; i < result.stickerPackMessage.length; i++) {
				const msg = await generateWAMessageFromContent(
					jid,
					{ stickerPackMessage: result.stickerPackMessage[i] },
					{ userJid, quoted }
				)
				await this.client.relayMessage(jid, msg.message, { messageId: msg.key.id })
				last = msg
				if (i < result.stickerPackMessage.length - 1) await delay(2000)
			}

			return last
		}

		const msg = await generateWAMessageFromContent(
			jid,
			{ stickerPackMessage: result?.stickerPackMessage ?? result },
			{ userJid, quoted }
		)
		await this.client.relayMessage(jid, msg.message, { messageId: msg.key.id })
		return msg
	}
}

// ─── No portado ───────────────────────────────────────────────────────────────
// VerticalAlbum, GridImage, VideoGrid y A2UI no se portan: usan
// botForwardedMessage con un botJid de Meta AI hardcodeado; son trucos de
// renderizado de IA, no constructores de botones.
// Tampoco se portan buildAutoBuilders / getAutoBuilders: derivan builders por
// reflexión del proto y son frágiles.
