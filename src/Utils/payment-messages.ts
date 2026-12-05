/**
 * src/Utils/payment-messages.ts
 *
 * Port de Elaina (src/Utils/payment-messages.js, MIT).
 * Builders/parsers de pagos: split payment y recordatorios de pago.
 *
 * MANEJA DINERO REAL. Se conservan todas las validaciones de Elaina:
 * - `money` recibe siempre el monto humano (no el escalado): 50000 con offset
 *   1000 viaja como 50000000; pasar el valor escalado por error sobrecobra x1000.
 * - Montos no negativos, moneda de exactamente 3 letras, offset entero positivo.
 * - `buildSplitPayment` exige splitId y al menos un participante con jid.
 *
 * Nota de proto: estas funciones devuelven objetos planos (sin proto.create),
 * así que compilan tal cual; pero en el cable necesitan que el WAProto tenga
 * los campos `splitPaymentMessage` / `paymentReminderMessage` (Elaina los
 * tiene; Baileys2027 NO, a 2026-12-05). Hasta la sincronización del proto, el
 * cliente descarta esos campos al codificar. Ver INFORME del lote.
 */

export const SplitPaymentStatus = Object.freeze({ PENDING: 0, PAID: 1 })

export const ReminderFrequency = Object.freeze({
	REMINDER_FREQUENCY_UNKNOWN: 0,
	WEEKLY: 1,
	BI_WEEKLY: 2,
	MONTHLY: 3,
	QUARTERLY: 4
})

export const ReminderStatus = Object.freeze({
	REMINDER_STATUS_UNKNOWN: 0,
	ACTIVE: 1,
	CANCELLED_BY_CREATOR: 2,
	STOPPED_BY_RECEIVER: 3,
	EXPIRED: 4,
	PAID: 5
})

export const MONEY_OFFSET = 1000

export type Money = {
	value: number
	offset: number
	currencyCode: string
}

const drop = <T extends Record<string, unknown>>(object: T): T => {
	for (const key of Object.keys(object)) {
		if (object[key] === undefined || object[key] === null) {
			delete object[key]
		}
	}

	return object
}

/**
 * Money travels as an integer scaled by offset, so 50000 rupiah at the usual
 * offset of 1000 goes on the wire as 50000000. Passing the scaled value by
 * mistake overcharges by three orders of magnitude, so the amount here is
 * always the human one.
 */
export const money = (amount: number | string, currencyCode: string, offset: number = MONEY_OFFSET): Money => {
	const value = Number(amount)
	if (!Number.isFinite(value) || value < 0) {
		throw new TypeError('money needs a non-negative amount')
	}

	if (typeof currencyCode !== 'string' || currencyCode.length !== 3) {
		throw new TypeError('money needs a three letter currency code, like IDR or USD')
	}

	if (!Number.isInteger(offset) || offset <= 0) {
		throw new TypeError('money offset must be a positive integer')
	}

	return { value: Math.round(value * offset), offset, currencyCode: currencyCode.toUpperCase() }
}

export const readMoney = (
	value: { value?: number | string; offset?: number | string; currencyCode?: string } | undefined | null
) => {
	if (!value?.offset) {
		return undefined
	}

	return {
		amount: Number(value.value) / Number(value.offset),
		currencyCode: value.currencyCode
	}
}

export type SplitPaymentParticipantInput = {
	jid: string
	amount?: number | string
	currency?: string
	status?: number
}

export const buildSplitPayment = ({
	splitId,
	total,
	currency,
	description,
	requesterJid,
	participants = [],
	createdAt
}: {
	splitId?: string
	total?: number | string
	currency?: string
	description?: string
	requesterJid?: string
	participants?: SplitPaymentParticipantInput[]
	createdAt?: number | string
} = {}) => {
	if (!splitId) {
		throw new TypeError('buildSplitPayment needs a splitId, the update message is keyed on it')
	}

	if (!participants.length) {
		throw new TypeError('buildSplitPayment needs at least one participant')
	}

	return drop({
		splitId: String(splitId),
		totalAmount: total === undefined ? undefined : money(total, currency as string),
		description,
		requesterJid,
		participants: participants.map((participant, index) => {
			if (!participant?.jid) {
				throw new TypeError(`participant ${index} needs a jid`)
			}

			return drop({
				jid: participant.jid,
				amount:
					participant.amount === undefined
						? undefined
						: money(participant.amount, participant.currency ?? (currency as string)),
				status: participant.status ?? SplitPaymentStatus.PENDING
			})
		}),
		createdAtMs: createdAt === undefined ? Date.now() : Number(createdAt)
	})
}

export const buildSplitPaymentUpdate = ({
	splitId,
	participantJid
}: { splitId?: string; participantJid?: string } = {}) => {
	if (!splitId || !participantJid) {
		throw new TypeError('buildSplitPaymentUpdate needs both splitId and participantJid')
	}

	return { splitId: String(splitId), participantJid }
}

export const buildPaymentReminder = ({
	reminderId,
	instanceId,
	description,
	frequency = ReminderFrequency.MONTHLY,
	status = ReminderStatus.ACTIVE,
	amount,
	currency,
	payeeVpa,
	payeeJid,
	payerJid
}: {
	reminderId?: string
	instanceId?: string
	description?: string
	frequency?: number
	status?: number
	amount?: number | string
	currency?: string
	payeeVpa?: string
	payeeJid?: string
	payerJid?: string
} = {}) => {
	if (!reminderId) {
		throw new TypeError('buildPaymentReminder needs a reminderId')
	}

	return drop({
		reminderId: String(reminderId),
		instanceId: instanceId === undefined ? undefined : String(instanceId),
		description,
		frequency,
		status,
		amount: amount === undefined ? undefined : money(amount, currency as string),
		payeeVpa,
		payeeJid,
		payerJid
	})
}

export const readSplitPayment = (msg: { message?: Record<string, any> } | Record<string, any> | undefined | null) => {
	const message =
		(msg as { message?: Record<string, any> } | undefined)?.message ?? (msg as Record<string, any> | undefined)
	const split = message?.splitPaymentMessage
	if (!split) {
		return null
	}

	return drop({
		splitId: split.splitId,
		total: readMoney(split.totalAmount),
		description: split.description,
		requesterJid: split.requesterJid,
		createdAtMs: split.createdAtMs === undefined ? undefined : Number(split.createdAtMs),
		participants: (split.participants ?? []).map((participant: Record<string, any>) =>
			drop({
				jid: participant.jid,
				amount: readMoney(participant.amount),
				status: participant.status
			})
		)
	})
}

export const readPaymentReminder = (
	msg: { message?: Record<string, any> } | Record<string, any> | undefined | null
) => {
	const message =
		(msg as { message?: Record<string, any> } | undefined)?.message ?? (msg as Record<string, any> | undefined)
	const reminder = message?.paymentReminderMessage
	if (!reminder) {
		return null
	}

	return drop({
		reminderId: reminder.reminderId,
		instanceId: reminder.instanceId,
		description: reminder.description,
		frequency: reminder.frequency,
		status: reminder.status,
		amount: readMoney(reminder.amount),
		payeeVpa: reminder.payeeVpa,
		payeeJid: reminder.payeeJid,
		payerJid: reminder.payerJid
	})
}
