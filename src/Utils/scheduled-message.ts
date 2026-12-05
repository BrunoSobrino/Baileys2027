/**
 * src/Utils/scheduled-message.ts
 *
 * Port de Elaina (src/Utils/scheduled-message.js, MIT).
 * Mensajes programados con revelado condicional: cifra AES-256-GCM con
 * `revealKey` aleatoria (32 B) + `revealKeyId` (UUID), nodos meta
 * `scheduled_message`, ventana válida (10 min–14 días chat / 30 días canal)
 * y `MESSAGE_UNSCHEDULE` para cancelarlos.
 * Solo `crypto` de Node, sin dependencias.
 *
 * NOTA DE PROTO (bloqueante en el cable): el WAProto de Baileys2027 NO tiene
 * `Message.ConditionalRevealMessage` ni `ProtocolMessage.Type.MESSAGE_UNSCHEDULE`
 * (valor 32 en Elaina). `encodeScheduledMessage`/`buildConditionalRevealMessage`
 * lanzan un error claro hasta que se sincronice el proto; el resto (cifrado,
 * ventanas, `buildScheduledMsgMetaNode`) funciona tal cual. Las funciones que
 * no necesitan el tipo que falta usan el valor numérico 32 con cast y un
 * comentario, para que el código compile y se active solo con la llegada del
 * tipo. Ver INFORME del lote.
 */

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'crypto'
import { proto } from '../../WAProto/index.js'
import type { BinaryNode } from '../WABinary'

export const SCHEDULED_MSG_META_TYPE = 'scheduled_message'
export const SCHEDULED_MSG_MAX_PER_CHAT = 30
export const SCHEDULED_MSG_MAX_MEDIA = 1
export const SCHEDULED_MSG_RESOURCE_LIMIT_NACK_CODE = 419
export const SCHEDULED_MSG_REVEAL_KEY_BYTES = 32
export const SCHEDULED_MSG_REVEAL_KEY_IV_BYTES = 12
export const SCHEDULED_MSG_REVEAL_KEY_RETENTION_DAYS = 30
export const SCHEDULED_MSG_TAG_BYTES = 16

export const SCHEDULED_MSG_WINDOW = Object.freeze({
	chat: { minSeconds: 600, maxSeconds: 1209600 },
	newsletter: { minSeconds: 600, maxSeconds: 2592000 }
})

/** Valor de `ProtocolMessage.Type.MESSAGE_UNSCHEDULE` en el proto de Elaina (ausente en Baileys2027). */
export const SCHEDULED_MSG_UNSCHEDULE_TYPE = 32 as proto.Message.ProtocolMessage.Type

const requireConditionalRevealMessage = () => {
	const type = (proto.Message as unknown as Record<string, unknown>).ConditionalRevealMessage as
		| { ConditionalRevealMessageType: Record<string, number> }
		| undefined
	if (!type) {
		throw new TypeError(
			'scheduled messages need WAProto with Message.ConditionalRevealMessage (sync the proto from a newer WhatsApp Web snapshot first)'
		)
	}

	return type
}

export const generateRevealKey = (): Buffer => randomBytes(SCHEDULED_MSG_REVEAL_KEY_BYTES)

export const generateRevealKeyId = (): string => randomUUID()

export const encryptWithRevealKey = (
	plaintext: Uint8Array | string,
	revealKey: Uint8Array
): { encIv: Buffer; encPayload: Buffer } => {
	const key = Buffer.from(revealKey)
	if (key.length !== SCHEDULED_MSG_REVEAL_KEY_BYTES) {
		throw new TypeError(`reveal key must be ${SCHEDULED_MSG_REVEAL_KEY_BYTES} bytes`)
	}

	const encIv = randomBytes(SCHEDULED_MSG_REVEAL_KEY_IV_BYTES)
	const cipher = createCipheriv('aes-256-gcm', key, encIv)
	const body = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()])
	return { encIv, encPayload: Buffer.concat([body, cipher.getAuthTag()]) }
}

export const decryptWithRevealKey = (encPayload: Uint8Array, encIv: Uint8Array, revealKey: Uint8Array): Buffer => {
	const key = Buffer.from(revealKey)
	const payload = Buffer.from(encPayload)
	if (payload.length < SCHEDULED_MSG_TAG_BYTES) {
		throw new TypeError('encrypted payload is too short to carry an auth tag')
	}

	const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encIv))
	decipher.setAuthTag(payload.subarray(payload.length - SCHEDULED_MSG_TAG_BYTES))
	return Buffer.concat([
		decipher.update(payload.subarray(0, payload.length - SCHEDULED_MSG_TAG_BYTES)),
		decipher.final()
	])
}

export const buildConditionalRevealMessage = ({
	encPayload,
	encIv,
	revealKeyId
}: {
	encPayload: Uint8Array
	encIv: Uint8Array
	revealKeyId: string
}) => {
	const ConditionalRevealMessage = requireConditionalRevealMessage()
	return {
		conditionalRevealMessage: {
			conditionalRevealMessageType: ConditionalRevealMessage.ConditionalRevealMessageType.SCHEDULED_MESSAGE,
			encPayload: Buffer.from(encPayload),
			encIv: Buffer.from(encIv),
			revealKeyId
		}
	}
}

export const encodeScheduledMessage = (message: proto.IMessage, revealKey: Buffer = generateRevealKey()) => {
	const plaintext = proto.Message.encode(proto.Message.fromObject(message)).finish()
	const { encIv, encPayload } = encryptWithRevealKey(plaintext, revealKey)
	const revealKeyId = generateRevealKeyId()
	return {
		revealKey,
		revealKeyId,
		encIv,
		encPayload,
		message: buildConditionalRevealMessage({ encPayload, encIv, revealKeyId })
	}
}

export const decodeScheduledMessage = (
	conditionalRevealMessage:
		| { conditionalRevealMessage?: { encPayload?: Uint8Array; encIv?: Uint8Array } }
		| undefined
		| null,
	revealKey: Uint8Array
): proto.Message => {
	const inner = ((
		conditionalRevealMessage as
			| { conditionalRevealMessage?: { encPayload?: Uint8Array; encIv?: Uint8Array } }
			| undefined
	)?.conditionalRevealMessage ?? conditionalRevealMessage) as
		| { encPayload?: Uint8Array; encIv?: Uint8Array }
		| undefined
		| null
	if (!inner?.encPayload || !inner?.encIv) {
		throw new TypeError('conditionalRevealMessage is missing encPayload or encIv')
	}

	return proto.Message.decode(decryptWithRevealKey(inner.encPayload, inner.encIv, revealKey))
}

export const buildScheduledMsgMetaNode = ({
	kind = 'schedule',
	scheduledTimestampS,
	revealKeyId,
	revealKey
}: {
	kind?: 'schedule' | 'unschedule'
	scheduledTimestampS?: number | string
	revealKeyId?: string
	revealKey?: Uint8Array
}): BinaryNode => {
	if (!revealKeyId) {
		throw new TypeError('revealKeyId is required')
	}

	if (kind === 'schedule' && !revealKey) {
		throw new TypeError('scheduling requires the reveal key')
	}

	const attrs: Record<string, string> = { type: SCHEDULED_MSG_META_TYPE }
	if (kind === 'schedule') {
		if (!Number.isFinite(Number(scheduledTimestampS))) {
			throw new TypeError('scheduledTimestampS must be a unix timestamp in seconds')
		}

		attrs.st = String(Math.floor(Number(scheduledTimestampS)))
	}

	return {
		tag: 'meta',
		attrs,
		content: [
			{
				tag: 'key',
				attrs: { rkid: revealKeyId },
				content: kind === 'schedule' ? Buffer.from(revealKey as Uint8Array) : undefined
			}
		]
	}
}

export const buildUnscheduleProtocolMessage = (key: proto.IMessageKey) => ({
	protocolMessage: {
		key,
		type: SCHEDULED_MSG_UNSCHEDULE_TYPE
	}
})

export const isScheduledTimeValid = (
	scheduledTimestampS: number,
	nowSeconds: number = Math.floor(Date.now() / 1000),
	window: { minSeconds: number; maxSeconds: number } = SCHEDULED_MSG_WINDOW.chat
): boolean => {
	const rounded = Math.floor(nowSeconds / 60) * 60
	return scheduledTimestampS - rounded >= window.minSeconds && scheduledTimestampS - nowSeconds <= window.maxSeconds
}
