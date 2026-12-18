/**
 * src/Utils/native-flow.ts
 *
 * Port de Elaina (src/Utils/native-flow.js, MIT).
 * Catálogo de flujos nativos + `checkNativeFlowButtons`: dice qué botones
 * renderiza cada cliente (Android vs Web/iOS). Explica directamente el
 * problema del `cta_copy` que solo llega en Android y no en Web/iOS.
 * Constantes y validadores puros, sin red ni dependencias.
 */

export const NATIVE_FLOW_NAMES = Object.freeze([
	'booking_confirmation',
	'order_details',
	'order_status',
	'payment_status',
	'payment_method',
	'payment_reminder',
	'message_with_link',
	'message_with_link_status',
	'quick_reply',
	'single_select',
	'cta_call',
	'cta_url',
	'cta_catalog',
	'catalog_message',
	'payment_info',
	'cta_copy',
	'mixed',
	'galaxy_message',
	'cta_app',
	'call_permission_request',
	'payment_request',
	'api_signup',
	'inapp_signup',
	'form_message',
	'menu_options',
	'a2ui_reply_action',
	'account_authentication_request',
	'address_message',
	'mpm'
] as const)

export type NativeFlowName = (typeof NATIVE_FLOW_NAMES)[number]

const BUTTON_NAME_TO_FLOW = Object.freeze({
	review_and_pay: 'order_details',
	payment_info: 'payment_info',
	review_order: 'order_status',
	order_status: 'order_status',
	payment_status: 'payment_status',
	payment_method: 'payment_method',
	open_webview: 'message_with_link',
	message_with_link_status: 'message_with_link_status',
	cta_url: 'cta_url',
	cta_call: 'cta_call',
	quick_reply: 'quick_reply',
	single_select: 'single_select',
	catalog_message: 'catalog_message',
	cta_catalog: 'cta_catalog',
	cta_copy: 'cta_copy',
	galaxy_message: 'galaxy_message',
	payment_reminder: 'payment_reminder',
	booking_confirmation: 'booking_confirmation',
	call_permission_request: 'call_permission_request',
	payment_request: 'payment_request',
	api_signup: 'api_signup',
	inapp_signup: 'inapp_signup',
	cta_app: 'cta_app',
	form_message: 'form_message',
	account_authentication_request: 'account_authentication_request',
	address_message: 'address_message',
	mpm: 'mpm'
} as const)

export const WEB_SUPPORTED_INTERACTIVE_FLOWS = Object.freeze([
	'quick_reply',
	'single_select',
	'cta_call',
	'cta_url',
	'cta_catalog',
	'catalog_message',
	'cta_copy',
	'galaxy_message',
	'order_status',
	'payment_reminder',
	'booking_confirmation',
	'payment_request',
	'api_signup',
	'inapp_signup',
	'cta_app',
	'form_message'
] as const)

export const NATIVE_FLOW_BUTTON_LIMIT = Object.freeze({
	quickReply: 10,
	other: 3
})

export const IN_THREAD_AUTH_STATUS = Object.freeze({
	VERIFIED: 'VERIFIED',
	VERIFICATION_FAILED: 'VERIFICATION_FAILED',
	INTERACTION_CANCELED: 'INTERACTION_CANCELED',
	UNSUPPORTED: 'UNSUPPORTED'
})

const IN_THREAD_AUTH_STATUSES = Object.freeze(Object.values(IN_THREAD_AUTH_STATUS))

export const accountAuthenticationRequest = ({
	businessId,
	ttlMinutes
}: { businessId?: string; ttlMinutes?: number } = {}) => {
	if (typeof businessId !== 'string' || businessId.trim() === '') {
		throw new TypeError('accountAuthenticationRequest requires a businessId')
	}

	if (!Number.isInteger(ttlMinutes) || (ttlMinutes as number) <= 0) {
		throw new TypeError('accountAuthenticationRequest requires a positive ttlMinutes integer')
	}

	return {
		account_authentication_request: {
			business_id: businessId,
			ttl_minutes: ttlMinutes
		}
	}
}

export const accountAuthenticationResponse = ({
	businessScopedPasskeyHash,
	status
}: {
	businessScopedPasskeyHash?: string
	status?: string
} = {}) => {
	if (typeof businessScopedPasskeyHash !== 'string' || businessScopedPasskeyHash.trim() === '') {
		throw new TypeError('accountAuthenticationResponse requires a businessScopedPasskeyHash')
	}

	if (!IN_THREAD_AUTH_STATUSES.includes(status as (typeof IN_THREAD_AUTH_STATUS)[keyof typeof IN_THREAD_AUTH_STATUS])) {
		throw new TypeError('accountAuthenticationResponse status must be one of ' + IN_THREAD_AUTH_STATUSES.join(', '))
	}

	return {
		account_authentication_request: {
			business_scoped_passkey_hash: businessScopedPasskeyHash,
			status
		}
	}
}

// Object.hasOwn con cast: la lib ES2020 del tsconfig no lo tipa, pero el
// runtime (Node >= 16.9) lo trae. 'constructor'/'toString' no se cuelan
// como flujo por el prototipo.
const hasOwn = (Object as unknown as { hasOwn: (obj: object, key: PropertyKey) => boolean }).hasOwn

export const getNativeFlowNameByButtonName = (name: string | undefined | null): string | undefined =>
	typeof name === 'string' && hasOwn(BUTTON_NAME_TO_FLOW, name)
		? (BUTTON_NAME_TO_FLOW as Record<string, string>)[name]
		: undefined

/**
 * Nombre `native_flow` del nodo biz: el flujo del primer botón válido
 * (p. ej. `cta_copy` se anuncia como `cta_copy`, no como `mixed`).
 * `mixed` solo cuando no hay botones, el primer botón es desconocido, se
 * supera el límite de agrupación, se mezcla quick_reply con otros tipos o
 * un botón posterior mapea a un flujo que Web no renderiza.
 */
export const getNativeFlowNameForButtons = (
	buttons: readonly { name?: string | null }[] | undefined | null
): string => {
	if (!buttons?.length) {
		return 'mixed'
	}

	const first = buttons[0]
	const firstIsQuickReply = first?.name === 'quick_reply'
	const limit = firstIsQuickReply ? NATIVE_FLOW_BUTTON_LIMIT.quickReply : NATIVE_FLOW_BUTTON_LIMIT.other
	const breaksGrouping =
		buttons.length > limit ||
		buttons.slice(1).some(button => {
			const mapped = getNativeFlowNameByButtonName(button?.name)
			const nameAllowed =
				mapped === undefined || (WEB_SUPPORTED_INTERACTIVE_FLOWS as readonly string[]).includes(mapped)
			return !nameAllowed || (button?.name === 'quick_reply') !== firstIsQuickReply
		})

	if (breaksGrouping) {
		return 'mixed'
	}

	return getNativeFlowNameByButtonName(first?.name) ?? 'mixed'
}

export const isWebSupportedButtonName = (name: string): boolean => {
	const flow = getNativeFlowNameByButtonName(name)
	return flow !== undefined && (WEB_SUPPORTED_INTERACTIVE_FLOWS as readonly string[]).includes(flow)
}

export type NativeFlowButtonInput = string | { name?: string }

export type NativeFlowCheck = {
	ok: boolean
	limit: number
	problems: string[]
	unsupported: string[]
}

export const checkNativeFlowButtons = (buttons: NativeFlowButtonInput[] | undefined | null): NativeFlowCheck => {
	const list = (Array.isArray(buttons) ? buttons : []).map(button =>
		typeof button === 'string' ? { name: button } : button
	)
	const problems: string[] = []

	if (!list.length) {
		return { ok: true, limit: NATIVE_FLOW_BUTTON_LIMIT.other, problems, unsupported: [] }
	}

	const firstIsQuickReply = list[0]?.name === 'quick_reply'
	const limit = firstIsQuickReply ? NATIVE_FLOW_BUTTON_LIMIT.quickReply : NATIVE_FLOW_BUTTON_LIMIT.other

	if (list.length > limit) {
		problems.push(
			`WhatsApp Web renders at most ${limit} buttons when the first one is ${firstIsQuickReply ? 'quick_reply' : 'not quick_reply'}, got ${list.length}`
		)
	}

	const unsupported = [
		...new Set(list.map(button => button?.name).filter(name => !isWebSupportedButtonName(name as string)))
	]
	for (const name of unsupported) {
		problems.push(`"${name}" is not a native flow WhatsApp Web or iOS can render, only Android shows it`)
	}

	const mixesKinds = list.slice(1).some(button => (button?.name === 'quick_reply') !== firstIsQuickReply)
	if (mixesKinds) {
		problems.push('quick_reply buttons cannot be mixed with other button types in one message')
	}

	return { ok: problems.length === 0, limit, problems, unsupported: unsupported as string[] }
}
