/**
 * src/Utils/html-app.ts
 *
 * Validación de mini-apps HTML para enviar como AIRich (`htmlSection`).
 *
 * Portado a TypeScript desde el archivo JavaScript ESM de Elaina
 * `src/Utils/html-app.js` (97 líneas, SHA de blob GitHub
 * `60fd1026a27ef7bc422a4fe56ad43ca52c002efc`).
 *
 * Elaina Baileys maintained distribution. Upstream notices and license are
 * preserved in LICENSE and NOTICE.md.
 *
 * Las reglas se midieron empíricamente por Elaina en el WebView de WhatsApp:
 * la página corre en un origen opaco sin red, sin contexto seguro y sin
 * almacenamiento, y un mensaje de más de 1 MiB lo descarta el cliente
 * receptor en silencio. `checkHtmlApp` detecta esas condiciones antes de
 * enviar, para que la app no llegue como silencio.
 *
 * Sin dependencias externas: solo Node built-in (`Buffer`).
 */

/** Techo absoluto del mensaje: 1 MiB (más allá el cliente lo descarta en silencio). */
export const HTML_APP_MESSAGE_CEILING = 1024 * 1024

/** Presupuesto recomendado: 960 KiB. */
export const HTML_APP_BYTE_BUDGET = 960 * 1024

/** Alias del presupuesto. */
export const HTML_APP_BYTE_LIMIT = HTML_APP_BYTE_BUDGET

/**
 * Calcula los bytes "en el cable": el HTML serializado a JSON con todo lo
 * no-ASCII escapado como `\uXXXX`, como lo envía el protocolo.
 */
export const wireBytes = (html: string): number =>
	Buffer.byteLength(
		JSON.stringify(String(html)).replace(
			/[\u007f-\uffff]/g,
			c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
		),
		'utf-8'
	)

const STORAGE_APIS = ['localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'caches']

const strip = (html: string): string =>
	html
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/data:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]*;base64,[A-Za-z0-9+/=]+/gi, 'data:')

const hasVisibilityGuard = (source: string): boolean =>
	/document\.(hidden|visibilityState)|visibilitychange|IntersectionObserver|cancelAnimationFrame|clearInterval/.test(
		source
	)

export interface CheckHtmlAppOptions {
	/** Altura fijada de la app (si se pasa, no se exige reportarla). */
	height?: number
	/** Presupuesto máximo en bytes en el cable; por defecto `HTML_APP_BYTE_BUDGET`. */
	maxBytes?: number
}

export interface HtmlAppCheckResult {
	/** `true` si no hay ningún problema (puede haber advertencias). */
	ok: boolean
	/** Tamaño del HTML en bytes UTF-8. */
	bytes: number
	/** Tamaño "en el cable" (JSON escapado). */
	wireBytes: number
	/** Bytes de medio incrustado (`data:` base64) dentro del HTML. */
	embeddedBytes: number
	/** Problemas: la app no debería enviarse así. */
	problems: string[]
	/** Advertencias: la app se puede enviar, pero conviene revisarla. */
	warnings: string[]
}

/** Valida la mini-app HTML y devuelve `{ ok, bytes, wireBytes, embeddedBytes, problems[], warnings[] }`. */
export const checkHtmlApp = (
	html: string,
	{ height, maxBytes = HTML_APP_BYTE_BUDGET }: CheckHtmlAppOptions = {}
): HtmlAppCheckResult => {
	if (typeof html !== 'string') {
		throw new TypeError('checkHtmlApp requires an HTML string')
	}

	const bytes = Buffer.byteLength(html, 'utf-8')
	const wire = wireBytes(html)
	const source = strip(html)
	const problems: string[] = []
	const warnings: string[] = []

	if (wire > maxBytes) {
		problems.push(
			`${Math.round(wire / 1024)}KB on the wire, over the ${Math.round(maxBytes / 1024)}KB budget — a message past ${Math.round(HTML_APP_MESSAGE_CEILING / 1024)}KB is dropped by the receiving client, which logs it and renders nothing, so this one would arrive as silence`
		)
	}

	if (wire > bytes * 1.15) {
		warnings.push(
			`escaping inflates this page from ${Math.round(bytes / 1024)}KB to ${Math.round(wire / 1024)}KB — every non-ASCII character is rewritten as \\uXXXX, so emoji and accents cost up to three times their size`
		)
	}

	const remote = [...source.matchAll(/\b(?:src|href)\s*=\s*["']?(https?:)?\/\//gi)]
	if (remote.length) {
		problems.push(
			`${remote.length} remote subresource${remote.length === 1 ? '' : 's'} — the page runs in an opaque origin with no network, so every one of them fails silently; embed as data: URIs instead`
		)
	}

	if (/\bfetch\s*\(|XMLHttpRequest|navigator\.sendBeacon|new\s+EventSource/.test(source)) {
		problems.push(
			'a call over the HTTP stack — fetch, XHR, sendBeacon and EventSource were measured dead in this WebView, and no securitypolicyviolation fires to tell the page why'
		)
	}

	const socket = /new\s+WebSocket/.test(source)
	const peer = /RTCPeerConnection/.test(source)
	if (socket && !/wss:\/\//.test(source)) {
		problems.push(
			'a WebSocket on something other than wss:// — the page is not a secure context, and a cleartext ws:// endpoint sends the room and every move in the open'
		)
	}

	if ((socket || peer) && !hasVisibilityGuard(source)) {
		warnings.push(
			'a live connection with nothing closing it — the bubble outlives the screen, so close or pause the socket on visibilitychange'
		)
	}

	const storage = STORAGE_APIS.filter(api => source.includes(api))
	if (storage.length) {
		problems.push(
			`${storage.join(', ')} — every storage API throws SecurityError in an opaque origin, so the catch branch always runs`
		)
	}

	if (/crypto\.subtle/.test(source)) {
		problems.push('crypto.subtle needs a secure context and this page is not one')
	}

	const rafLoop = /requestAnimationFrame/.test(source)
	const interval = /setInterval\s*\(/.test(source)
	if ((rafLoop || interval) && !hasVisibilityGuard(source)) {
		problems.push(
			'an animation or timer loop with nothing to stop it — the bubble stays alive while the chat scrolls, so it keeps burning CPU and battery off-screen; gate it on document.hidden or an IntersectionObserver'
		)
	}

	const reportsHeight = /AndroidBridge\s*\.\s*updateSize/.test(source)
	if (height === undefined && !reportsHeight) {
		const pinned = /(?:html|body)[^{}]*\{[^{}]*height\s*:\s*\d/i.test(source)
		if (!pinned) {
			warnings.push(
				'no height settled — pass height or autoHeight to sendHtmlApp, or call AndroidBridge.updateSize yourself, or the host and the page measure each other and the card shudders'
			)
		}
	}

	if (/aspect-ratio\s*:/i.test(source)) {
		warnings.push('aspect-ratio makes the height depend on the width, which is the layout chase the host cannot settle')
	}

	if (/<canvas[^>]*style\s*=\s*["'][^"']*height\s*:\s*auto/i.test(source)) {
		warnings.push('a canvas at height:auto resizes with the bubble; give it pixel dimensions')
	}

	const dataUris = [...html.matchAll(/data:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]*;base64,([A-Za-z0-9+/=]+)/gi)]
	const embedded = dataUris.reduce((total, match) => total + (match[1] ?? '').length, 0)
	if (embedded > bytes * 0.6 && dataUris.length) {
		warnings.push(
			`${Math.round(embedded / 1024)}KB of the page is embedded media — shrink it before the byte budget forces you to`
		)
	}

	return { ok: problems.length === 0, bytes, wireBytes: wire, embeddedBytes: embedded, problems, warnings }
}
