import type { WAMessage, WAMessageContent, WAMessageKey } from '../Types/index.js'
import { downloadMediaMessage, extractMessageContent } from './messages.js'

/**
 * readViewOnce: lee el contenido de un mensaje view-once y descarga su media.
 *
 * A diferencia del helper de Elaina (que sin store dormía ~30 s y devolvía
 * buffer nulo), aquí se espera por eventos reales del socket: si el mensaje
 * citado no trae media descargable (sin mediaKey/directPath/url, típico del
 * placeholder en modo Web), se pide el reenvío PDO con
 * `conn.requestPlaceholderResend(key)` y se espera a que el mensaje completo
 * llegue por `messages.upsert`/`messages.update`, correlacionando por el id
 * original o por el alias PDO (`messageStubParameters` con id `3EB0…`).
 * Con `store` opcional también se consulta el store al inicio y al llegar
 * cada evento. Si vence `timeoutMs` se devuelve `buffer: null` sin colgar y
 * sin dejar listeners registrados.
 */

export interface ReadViewOnceStore {
	loadMessageById?: (id: string) => Promise<WAMessage | undefined | null>
	loadMessage?: (jid: string, id: string) => Promise<WAMessage | undefined | null>
}

export interface ReadViewOnceConnection {
	ev?: {
		on: (event: string, listener: (payload: any) => void) => unknown
		off?: (event: string, listener: (payload: any) => void) => unknown
		removeListener?: (event: string, listener: (payload: any) => void) => unknown
	}
	requestPlaceholderResend?: (key: WAMessageKey) => Promise<unknown>
	updateMediaMessage?: (message: WAMessage) => Promise<WAMessage>
	/** Descargador alternativo (tests / wrappers); por defecto downloadMediaMessage. */
	downloadMediaMessage?: typeof downloadMediaMessage
	logger?: any
}

export interface ReadViewOnceOptions {
	store?: ReadViewOnceStore
	timeoutMs?: number
}

export interface ReadViewOnceResult {
	buffer: Buffer | null
	message: WAMessage
	mediaType?: string
	mimetype?: string
	caption?: string
}

const MEDIA_KEYS = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'] as const

const unwrapContent = (content: WAMessageContent | null | undefined): WAMessageContent | undefined => {
	let current: any = content
	for (let i = 0; i < 10 && current; i++) {
		const inner =
			current.viewOnceMessage?.message ||
			current.viewOnceMessageV2?.message ||
			current.viewOnceMessageV2Extension?.message ||
			current.ephemeralMessage?.message ||
			current.deviceSentMessage?.message ||
			current.documentWithCaptionMessage?.message
		if (!inner) {
			break
		}

		current = inner
	}

	return extractMessageContent(current) || current || undefined
}

interface MediaInfo {
	mediaType: string
	media: any
	downloadable: boolean
}

const mediaInfoOf = (message: WAMessage | undefined | null): MediaInfo | undefined => {
	const content: any = unwrapContent(message?.message)
	if (!content) {
		return undefined
	}

	for (const key of MEDIA_KEYS) {
		const media = content[key]
		if (media && typeof media === 'object') {
			const hasKey = !!media.mediaKey && (media.mediaKey.length ?? 0) > 0
			const hasPath = !!(media.directPath || media.url)
			return {
				mediaType: key.replace('Message', ''),
				media,
				downloadable: hasKey && hasPath
			}
		}
	}

	return undefined
}

const stubIds = (message: any): string[] =>
	Array.isArray(message?.messageStubParameters)
		? message.messageStubParameters.filter((p: unknown): p is string => typeof p === 'string' && !!p)
		: []

export const readViewOnce = async (
	conn: ReadViewOnceConnection,
	quotedMessage: WAMessage,
	{ store, timeoutMs = 30_000 }: ReadViewOnceOptions = {}
): Promise<ReadViewOnceResult> => {
	const download = conn?.downloadMediaMessage || downloadMediaMessage
	const logger = conn?.logger

	const finish = async (message: WAMessage): Promise<ReadViewOnceResult> => {
		const info = mediaInfoOf(message)
		if (!info?.downloadable) {
			return {
				buffer: null,
				message,
				mediaType: info?.mediaType,
				mimetype: info?.media?.mimetype,
				caption: info?.media?.caption
			}
		}

		const buffer = await download(
			message,
			'buffer',
			{},
			conn?.updateMediaMessage ? { reuploadRequest: conn.updateMediaMessage.bind(conn), logger } : undefined
		)
		return {
			buffer: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer as any),
			message,
			mediaType: info.mediaType,
			mimetype: info.media?.mimetype,
			caption: info.media?.caption
		}
	}

	if (mediaInfoOf(quotedMessage)?.downloadable) {
		return finish(quotedMessage)
	}

	const key = quotedMessage?.key || {}
	const originalId = key.id || undefined
	const remoteJid = key.remoteJid || undefined
	// Ids que identifican a este mensaje: el original y el alias PDO 3EB0…
	// que el propio placeholder ya pudiera traer en messageStubParameters.
	const knownIds = new Set<string>()
	if (originalId) {
		knownIds.add(originalId)
	}

	for (const id of stubIds(quotedMessage)) {
		if (id.startsWith('3EB0')) {
			knownIds.add(id)
		}
	}

	const fromStore = async (): Promise<WAMessage | undefined> => {
		if (!store || !originalId) {
			return undefined
		}

		try {
			const byId = store.loadMessageById ? await store.loadMessageById(originalId) : undefined
			if (mediaInfoOf(byId)?.downloadable) {
				return byId!
			}

			if (store.loadMessage && remoteJid) {
				const byJid = await store.loadMessage(remoteJid, originalId)
				if (mediaInfoOf(byJid)?.downloadable) {
					return byJid!
				}
			}
		} catch (error) {
			logger?.debug?.({ error }, 'readViewOnce: store lookup failed')
		}

		return undefined
	}

	const stored = await fromStore()
	if (stored) {
		return finish(stored)
	}

	if (!conn?.ev?.on || !originalId) {
		return finish(quotedMessage)
	}

	const correlated = (candidate: any): boolean => {
		if (!candidate?.key?.id) {
			return false
		}

		if (knownIds.has(candidate.key.id)) {
			return true
		}

		// El reenvío PDO llega con id nuevo y el id original (o el alias
		// 3EB0…) en messageStubParameters.
		return stubIds(candidate).some(id => knownIds.has(id))
	}

	const arrived = await new Promise<WAMessage | undefined>(resolve => {
		let settled = false
		const done = (message?: WAMessage) => {
			if (settled) {
				return
			}

			settled = true
			clearTimeout(timer)
			const off = conn.ev!.off || conn.ev!.removeListener
			off?.call(conn.ev, 'messages.upsert', onUpsert)
			off?.call(conn.ev, 'messages.update', onUpdate)
			resolve(message)
		}

		const consider = (candidate: any) => {
			if (settled || !correlated(candidate)) {
				return
			}

			// Aprender el alias PDO para correlacionar eventos posteriores.
			if (candidate.key?.id) {
				knownIds.add(candidate.key.id)
			}

			for (const id of stubIds(candidate)) {
				if (id.startsWith('3EB0')) {
					knownIds.add(id)
				}
			}

			if (mediaInfoOf(candidate)?.downloadable) {
				done(candidate)
				return
			}

			// El evento puede llegar antes de que el store lo persista:
			// re-consultar el store al llegar cada evento correlacionado.
			void fromStore().then(found => {
				if (found) {
					done(found)
				}
			})
		}

		const onUpsert = (payload: any) => {
			const messages = Array.isArray(payload) ? payload : payload?.messages
			if (Array.isArray(messages)) {
				for (const message of messages) {
					consider(message)
				}
			}
		}

		const onUpdate = (payload: any) => {
			const updates = Array.isArray(payload) ? payload : [payload]
			for (const entry of updates) {
				if (!entry?.key) {
					continue
				}

				consider({
					key: entry.key,
					message: entry.update?.message ?? entry.message,
					messageStubParameters: entry.update?.messageStubParameters ?? entry.messageStubParameters
				})
			}
		}

		const timer = setTimeout(() => done(undefined), Math.max(0, timeoutMs))
		// No mantener vivo el proceso solo por esta espera.
		;(timer as any)?.unref?.()

		conn.ev!.on('messages.upsert', onUpsert)
		conn.ev!.on('messages.update', onUpdate)

		if (conn.requestPlaceholderResend) {
			Promise.resolve()
				.then(() => conn.requestPlaceholderResend!(key))
				.catch(error => logger?.debug?.({ error }, 'readViewOnce: placeholder resend request failed'))
		}

		// Por si el mensaje completo ya entró al store entre la primera
		// consulta y el registro de listeners.
		void fromStore().then(found => {
			if (found) {
				done(found)
			}
		})
	})

	return finish(arrived || quotedMessage)
}
