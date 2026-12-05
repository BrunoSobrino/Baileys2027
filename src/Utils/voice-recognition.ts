/**
 * src/Utils/voice-recognition.ts
 *
 * Port de Elaina (src/Utils/voice-recognition.js, MIT).
 * Comandos por voz: `bindVoiceRecognition` escucha `messages.upsert`, descarga
 * notas de voz (límites 60 s / 16 MB por defecto), las pasa a
 * `config.voiceRecognition.transcribe` (función del bot), detecta wake-phrase
 * o cita al bot y emite `voice.transcription` / `voice.command`.
 *
 * Elaina NO trae STT propio ni manda el audio a ningún servicio: el audio
 * solo va al transcriptor que configure el bot. Sin transcriptor configurado
 * (o con `enabled: false`), `bindVoiceRecognition` no hace nada y devuelve un
 * desuscriptor vacío. El socket se tipa como `any`, como el `SocketClient` de
 * builders.ts, hasta integrarlo con el tipo WASocket del repo.
 */

import { areJidsSameUser, isJidGroup, jidNormalizedUser } from '../WABinary/index.js'
import { normalizeMessageContent } from './messages.js'
import { downloadContentFromMessage } from './messages-media.js'

// TODO: tipar con WASocket — el cliente/socket se tipa como `any` para que
// compile mientras se integra con el tipo WASocket del repo.
type SocketClient = any

const DEFAULT_MAX_DURATION = 60
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024

const streamToBuffer = async (stream: AsyncIterable<Uint8Array>, maxBytes: number): Promise<Buffer> => {
	const chunks: Buffer[] = []
	let total = 0
	for await (const chunk of stream) {
		const buffer = Buffer.from(chunk)
		total += buffer.length
		if (maxBytes && total > maxBytes) {
			throw new Error('voice message exceeds maxBytes')
		}

		chunks.push(buffer)
	}

	return Buffer.concat(chunks)
}

export const normalizeVoiceText = (value: unknown): string =>
	String(value ?? '')
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim()

export const matchVoiceWakePhrase = (
	transcript: unknown,
	phrases: string | string[] = []
): { phrase: string; normalizedPhrase: string; normalizedTranscript: string } | null => {
	const normalizedTranscript = normalizeVoiceText(transcript)
	if (!normalizedTranscript) {
		return null
	}

	const candidates = [
		...new Map(
			(Array.isArray(phrases) ? phrases : [phrases])
				.map(phrase => ({ raw: String(phrase ?? '').trim(), normalized: normalizeVoiceText(phrase) }))
				.filter(phrase => phrase.normalized)
				.map(phrase => [phrase.normalized, phrase] as [string, { raw: string; normalized: string }])
		).values()
	].sort((a, b) => b.normalized.length - a.normalized.length)
	for (const phrase of candidates) {
		const index = ` ${normalizedTranscript} `.indexOf(` ${phrase.normalized} `)
		if (index >= 0) {
			return {
				phrase: phrase.raw,
				normalizedPhrase: phrase.normalized,
				normalizedTranscript
			}
		}
	}

	return null
}

export const removeVoiceWakePhrase = (transcript: unknown, wakePhrase: unknown): string => {
	const normalizedTranscript = normalizeVoiceText(transcript)
	const normalizedPhrase = normalizeVoiceText(wakePhrase)
	if (!normalizedPhrase) {
		return normalizedTranscript
	}

	const words = normalizedTranscript.split(' ')
	const phraseWords = normalizedPhrase.split(' ')
	for (let index = 0; index <= words.length - phraseWords.length; index += 1) {
		if (phraseWords.every((word, offset) => words[index + offset] === word)) {
			words.splice(index, phraseWords.length)
			break
		}
	}

	return words.join(' ').trim()
}

export type VoiceRecognitionConfig = {
	enabled?: boolean
	/** Función del bot que transcribe el audio. Sin ella no hay reconocimiento. */
	transcribe?: (
		input: Record<string, any>
	) => Promise<string | { text?: string; transcript?: string; [key: string]: unknown } | unknown>
	wakePhrases?: string | string[]
	getWakePhrases?: (context: Record<string, any>) => Promise<string | string[] | undefined | null>
	shouldProcess?: (context: Record<string, any>) => Promise<boolean> | boolean
	allowFromMe?: boolean
	/** Solo notas de voz (ptt). Por defecto true. */
	pttOnly?: boolean
	maxDuration?: number
	maxBytes?: number
	downloadOptions?: Record<string, any>
	allowQuotedActivation?: boolean
}

export type VoiceRecognitionSocketConfig = {
	voiceRecognition?: VoiceRecognitionConfig
	getMessage?: (key: Record<string, any>) => Promise<Record<string, any> | undefined>
	logger?: { warn?: (obj: Record<string, any>, msg?: string) => void }
}

const getVoiceSenderJid = (message: Record<string, any>): string | undefined =>
	jidNormalizedUser(
		message?.key?.participantAlt || message?.key?.participant || message?.key?.remoteJidAlt || message?.key?.remoteJid
	)

const isQuotedToSelf = async ({
	message,
	audioMessage,
	meId,
	meLid,
	getMessage
}: {
	message: Record<string, any>
	audioMessage: Record<string, any>
	meId?: string
	meLid?: string
	getMessage?: VoiceRecognitionSocketConfig['getMessage']
}): Promise<boolean> => {
	const contextInfo = audioMessage?.contextInfo
	if (!contextInfo?.quotedMessage && !contextInfo?.stanzaId) {
		return false
	}

	const quotedAuthor = contextInfo.participantAlt || contextInfo.participant
	if (quotedAuthor && (areJidsSameUser(quotedAuthor, meId) || areJidsSameUser(quotedAuthor, meLid))) {
		return true
	}

	if (!contextInfo.stanzaId || typeof getMessage !== 'function') {
		return false
	}

	const target = await getMessage({
		remoteJid: message.key.remoteJid,
		remoteJidAlt: message.key.remoteJidAlt,
		participant: quotedAuthor,
		id: contextInfo.stanzaId
	})
	return target?.key?.fromMe === true
}

const normalizeTranscriptionResult = (value: unknown): Record<string, any> => {
	if (typeof value === 'string') {
		return { text: value }
	}

	if (value && typeof value === 'object') {
		return {
			...(value as Record<string, any>),
			text: String((value as Record<string, any>).text ?? (value as Record<string, any>).transcript ?? '')
		}
	}

	return { text: '' }
}

const getWakePhrases = async (
	voiceRecognition: VoiceRecognitionConfig,
	context: Record<string, any>
): Promise<string[]> => {
	const staticPhrases = Array.isArray(voiceRecognition.wakePhrases)
		? voiceRecognition.wakePhrases
		: voiceRecognition.wakePhrases
			? [voiceRecognition.wakePhrases]
			: []
	const dynamicPhrases =
		typeof voiceRecognition.getWakePhrases === 'function' ? await voiceRecognition.getWakePhrases(context) : []
	return [
		...new Set(
			[...staticPhrases, ...(Array.isArray(dynamicPhrases) ? dynamicPhrases : dynamicPhrases ? [dynamicPhrases] : [])]
				.map(value => String(value ?? '').trim())
				.filter(Boolean)
		)
	]
}

export const bindVoiceRecognition = (
	sock: SocketClient,
	config: VoiceRecognitionSocketConfig = {},
	dependencies: { downloadContentFromMessage?: typeof downloadContentFromMessage } = {}
): (() => void) => {
	const voiceRecognition = config.voiceRecognition
	if (!voiceRecognition?.enabled || typeof voiceRecognition.transcribe !== 'function') {
		return () => undefined
	}

	const downloadContent = dependencies.downloadContentFromMessage || downloadContentFromMessage
	const transcribe = voiceRecognition.transcribe
	const getMessage = config.getMessage
	const logger = config.logger
	const handler = async ({ messages, type }: { messages?: Array<Record<string, any>>; type?: string }) => {
		if (type !== 'notify') {
			return
		}

		for (const message of messages || []) {
			try {
				if (!message?.message || (message.key?.fromMe && !voiceRecognition.allowFromMe)) {
					continue
				}

				const content = normalizeMessageContent(message.message)
				const audioMessage = (content as Record<string, any> | undefined)?.audioMessage
				if (!audioMessage) {
					continue
				}

				if ((voiceRecognition.pttOnly ?? true) && !audioMessage.ptt) {
					continue
				}

				const maxDuration = Number.isFinite(voiceRecognition.maxDuration)
					? Math.max(0, Number(voiceRecognition.maxDuration))
					: DEFAULT_MAX_DURATION
				if (maxDuration && Number(audioMessage.seconds || 0) > maxDuration) {
					continue
				}

				const chatJid = jidNormalizedUser(message.key.remoteJid)
				const senderJid = getVoiceSenderJid(message)
				const context: Record<string, any> = {
					message,
					audioMessage,
					chatJid,
					senderJid,
					isGroup: isJidGroup(chatJid)
				}
				if (typeof voiceRecognition.shouldProcess === 'function' && !(await voiceRecognition.shouldProcess(context))) {
					continue
				}

				const maxBytes = Number.isFinite(voiceRecognition.maxBytes)
					? Math.max(0, Number(voiceRecognition.maxBytes))
					: DEFAULT_MAX_BYTES
				const declaredBytes = Number(audioMessage.fileLength?.toString?.() || audioMessage.fileLength || 0)
				if (maxBytes && declaredBytes > maxBytes) {
					continue
				}

				const stream = await downloadContent(audioMessage, 'audio', voiceRecognition.downloadOptions || {})
				const buffer = await streamToBuffer(stream as AsyncIterable<Uint8Array>, maxBytes)
				const transcription = normalizeTranscriptionResult(
					await transcribe({
						...context,
						buffer,
						mimetype: audioMessage.mimetype || 'audio/ogg; codecs=opus'
					})
				)
				const transcript = transcription.text.trim()
				if (!transcript) {
					continue
				}

				const meId = sock.authState?.creds?.me?.id
				const meLid = sock.authState?.creds?.me?.lid
				const quoted =
					(voiceRecognition.allowQuotedActivation ?? true)
						? await isQuotedToSelf({ message, audioMessage, meId, meLid, getMessage })
						: false
				const phrases = quoted ? [] : await getWakePhrases(voiceRecognition, context)
				const wake = quoted ? null : matchVoiceWakePhrase(transcript, phrases)
				const activation = quoted ? 'quoted' : wake ? 'wake-phrase' : null
				const commandText = wake
					? removeVoiceWakePhrase(transcript, wake.normalizedPhrase)
					: normalizeVoiceText(transcript)
				const event = {
					...context,
					...transcription,
					transcript,
					commandText,
					activation,
					wakePhrase: wake?.phrase || null
				}
				sock.ev.emit('voice.transcription', event)
				if (activation) {
					sock.ev.emit('voice.command', event)
				}
			} catch (error) {
				logger?.warn?.({ err: error, key: message?.key }, 'voice recognition failed')
			}
		}
	}

	sock.ev.on('messages.upsert', handler)
	return () => sock.ev.off('messages.upsert', handler)
}
