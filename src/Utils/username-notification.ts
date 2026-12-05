/**
 * src/Utils/username-notification.ts
 *
 * Port de Elaina (src/Utils/username-notification.js + .d.ts, MIT).
 * Parsea las notificaciones de cambio de username que llegan por el
 * socket (`xwa2_notify_username_*`) a una forma plana y tipada. Puro,
 * sin I/O: solo normaliza el payload que le pasa el llamador.
 */

import { isUsernamePin } from './username'

const readString = (value: unknown): string | null =>
	typeof value === 'string' && value.trim().length > 0 ? value.trim() : null

export const normalizeUsernameJid = (jid: string | null | undefined): string | null => {
	const value = readString(jid)
	if (!value) {
		return null
	}

	return value.includes('@') ? value : `${value}@lid`
}

export interface UsernameNotification {
	operation:
		| 'UsernameSetNotification'
		| 'UsernameDeleteNotification'
		| 'UsernameUpdateNotification'
		| 'AccountSyncUsernameNotification'
	id: string | null
	username: string | null
	displayName: string | null
	state: string | null
	pin: string | null
	context: string | null
	hash: string | null
	self: boolean
	hasInfo: boolean
}

const baseNotification = (operation: UsernameNotification['operation']): UsernameNotification => ({
	operation,
	id: null,
	username: null,
	displayName: null,
	state: null,
	pin: null,
	context: null,
	hash: null,
	self: false,
	hasInfo: false
})

export const parseUsernameNotification = (operation: string, data: unknown): UsernameNotification | null => {
	if (!data || typeof data !== 'object') {
		return null
	}

	if (operation === 'UsernameSetNotification') {
		const payload = (data as any).xwa2_notify_username_on_change
		const id = normalizeUsernameJid(payload?.lid)
		if (!id) {
			return null
		}

		return {
			...baseNotification(operation),
			id,
			username: readString(payload?.username),
			hasInfo: true
		}
	}

	if (operation === 'UsernameDeleteNotification') {
		const payload = (data as any).xwa2_notify_username_delete
		const id = normalizeUsernameJid(payload?.lid)
		if (!id) {
			return null
		}

		return {
			...baseNotification(operation),
			id,
			displayName: readString(payload?.display_name),
			hasInfo: true
		}
	}

	if (operation === 'UsernameUpdateNotification') {
		const payload = (data as any).xwa2_notify_username_on_update_side_sub
		const hash = readString(payload?.hash)
		if (!hash) {
			return null
		}

		return {
			...baseNotification(operation),
			hash
		}
	}

	if (operation === 'AccountSyncUsernameNotification') {
		const payload = (data as any).xwa2_notify_wa_user
		const id = normalizeUsernameJid(payload?.lid_jid)
		if (!id) {
			return null
		}

		const info = payload?.username_info ?? null
		const pin = readString(info?.pin)
		return {
			...baseNotification(operation),
			id,
			username: readString(info?.username),
			state: readString(info?.state),
			pin: pin && isUsernamePin(pin) ? pin : null,
			context: readString(info?.context),
			self: true,
			hasInfo: !!info
		}
	}

	return null
}
