/**
 * src/Voip/signaling.ts
 *
 * Puente de señalización de llamadas: negocia la llamada con los servidores
 * de WhatsApp por XMPP sobre el socket ya autenticado (tokens TC, sesiones
 * Signal, descubrimiento de dispositivos del peer, colas de señalización
 * entrante/saliente, resolución LID↔PN).
 *
 * Portado a TypeScript desde Elaina (`src/Voip/signaling.js`, MIT).
 * El stack VoIP se atribuye en el NOTICE.md de Elaina al proyecto
 * `baileys-caller` de ShellTear, portado a ESM.
 *
 * Notas de integración:
 * - El módulo de Baileys se carga con import dinámico (`../index.js`), como
 *   en el origen: evita un import circular (`src/index.ts` re-exporta
 *   `Voip`, y `Voip` necesita los helpers binarios de Baileys). La
 *   interfaz `BaileysModule` describe solo lo que usa este archivo.
 * - El socket se tipa como `any` (precedente de `builders.ts`:
 *   `type SocketClient = any`): `WASocket` es un tipo enorme y la
 *   señalización toca `query`, `sendNode`, `waitForMessage`,
 *   `signalRepository`, `authState`, `ev` y `ws`.
 * - Sin dependencias nuevas. Todo el tráfico va por el socket de WhatsApp
 *   existente; no hay endpoints externos propios.
 */

import type { BinaryNode, JidServer } from '../WABinary/index.js'
import type { WasmEngine } from './wasm-engine.js'

// TODO: tipar con WASocket — el cliente/socket se tipa como `any` para que
// compile mientras se integra con el tipo WASocket del repo.
type SocketClient = any

const S_WHATSAPP_NET = '@s.whatsapp.net'
const TC_TOKEN_REQUEST_TIMEOUT_MS = 15000
const SESSION_CACHE_TTL_MS = 5 * 60000
const ACK_TIMEOUT_MS = 15000

/**
 * Ack del offer tal como lo devuelve el servidor. `error` es el código
 * del ack ('412', '439', ...) o null si el ack vino limpio; `timedOut`
 * marca que el ack nunca llegó (o el puente se desconectó esperándolo).
 * Sin JIDs ni IDs: solo el código, para poder registrarlo tal cual.
 */
export interface VoipOfferAck {
	error: string | null
	type: string | null
	timedOut?: boolean
}

/**
 * Superficie de Baileys que usa la señalización, cargada por import
 * dinámico. En el repo real se resuelve a `src/index.ts`.
 */
export interface BaileysModule {
	jidDecode: (jid: string) => { user?: string; server?: string; device?: number } | undefined
	jidEncode: (user: string, server: JidServer) => string
	decodeBinaryNode: (buffer: Buffer | Uint8Array) => Promise<BinaryNode>
	encodeBinaryNode: (node: BinaryNode) => Uint8Array
	getBinaryNodeChild: (node: BinaryNode, tag: string) => BinaryNode | undefined
	getBinaryNodeChildren: (node: BinaryNode, tag: string) => BinaryNode[]
	getAllBinaryNodeChildren: (node: BinaryNode) => BinaryNode[]
	encodeWAMessage: (message: Record<string, unknown>) => Uint8Array
	encodeSignedDeviceIdentity: (account: unknown, includeDeviceIdentity: boolean) => Uint8Array
	unpadRandomMax16: (data: Uint8Array) => Uint8Array
	parseAndInjectE2ESessions: (node: BinaryNode, repository: unknown) => Promise<void>
	USyncQuery: any
	USyncUser: any
	proto: any
}

let _baileysModule: BaileysModule | null = null

const loadBaileys = async (): Promise<BaileysModule> => {
	if (_baileysModule) {
		return _baileysModule
	}

	try {
		_baileysModule = (await import('../index.js')) as unknown as BaileysModule
		return _baileysModule
	} catch {
		throw new Error('Could not import internal Baileys2027 module.')
	}
}

const getNodeChildren = (node: BinaryNode): BinaryNode[] => (Array.isArray(node.content) ? node.content : [])

const setNodeChildren = (node: BinaryNode, children: BinaryNode[]): void => {
	node.content = children.length ? children : undefined
}

const replaceNodeChild = (node: BinaryNode, tag: string, nextChild: BinaryNode): void => {
	const children = getNodeChildren(node)
	const index = children.findIndex(child => child.tag === tag)
	if (index >= 0) {
		children[index] = nextChild
	} else {
		children.push(nextChild)
	}

	setNodeChildren(node, children)
}

const removeNodeChildrenByTag = (node: BinaryNode, tag: string): void => {
	setNodeChildren(
		node,
		getNodeChildren(node).filter(child => child.tag !== tag)
	)
}

const parseCountAttr = (value: unknown, fallback = 0): number => {
	const parsed = Number(value)
	return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * El motor espera la stanza completa `<call ...><offer/></call>`
 * (b64Stanza), no solo el hijo: sin los attrs del padre
 * (from/version/platform/id) descarta el offer en silencio y nunca
 * llega ReceivedCall. El hijo usable ya trae el `enc` descifrado.
 */
export const buildVoipIncomingStanza = (node: BinaryNode, child: BinaryNode): BinaryNode => ({
	tag: node.tag,
	attrs: { ...(node.attrs ?? {}) },
	content: [child]
})

/**
 * Variantes de ingesta del offer entrante. En vivo (2026-12-25) el
 * motor descartó en silencio la variante 1: offer registrado, enc
 * descifrado, platform correcto, pero nunca ReceivedCall ni
 * preaccept. Como el descarte no trae error, si no hay ReceivedCall
 * en ~1.5 s se reingiere el mismo offer (sigue timbrando) con otra
 * forma de stanza/peer hasta que una entre:
 * 1 stanza completa + peer dispositivo (actual)
 * 2 stanza completa + peer pelón (creator/from)
 * 3 stanza completa + peer caller_pn pelón
 * 4 hijo offer solo + peer dispositivo
 * 5 stanza completa, enc sin attrs + peer pelón
 * 6 stanza completa, attrs padre mínimos + caller_pn dispositivo
 */
export type VoipIncomingOfferVariant = 1 | 2 | 3 | 4 | 5 | 6

export const VOIP_INCOMING_OFFER_VARIANTS: VoipIncomingOfferVariant[] = [1, 2, 3, 4, 5, 6]

const cloneNodeDeep = (node: BinaryNode): BinaryNode => ({
	tag: node.tag,
	attrs: { ...(node.attrs ?? {}) },
	...(Array.isArray(node.content)
		? { content: node.content.map(child => cloneNodeDeep(child as BinaryNode)) }
		: node.content !== undefined
			? { content: node.content }
			: {})
})

export const buildVoipIncomingVariant = (
	node: BinaryNode,
	child: BinaryNode,
	variant: VoipIncomingOfferVariant
): BinaryNode => {
	if (variant === 4) {
		return cloneNodeDeep(child)
	}

	const offer = cloneNodeDeep(child)
	if (variant === 5 && Array.isArray(offer.content)) {
		for (const grandChild of offer.content as BinaryNode[]) {
			if (grandChild.tag === 'enc') {
				// El enc ya va descifrado (callKey cruda de 32 bytes);
				// sus attrs type/v/count describen el cifrado Signal
				// original y pueden hacer que el motor lo rechace.
				grandChild.attrs = {}
			}
		}
	}

	if (variant === 6) {
		const attrs: Record<string, string> = {}
		for (const key of ['from', 'id', 'platform', 'version']) {
			if (node.attrs?.[key] !== undefined) {
				attrs[key] = node.attrs[key]
			}
		}

		return { tag: node.tag, attrs, content: [offer] }
	}

	return buildVoipIncomingStanza(node, offer)
}

type JidDecodeFn = BaileysModule['jidDecode']
type JidEncodeFn = BaileysModule['jidEncode']

// Servidores que no son un usuario: una llamada de grupo se direcciona a
// `<call-id>@call` y un grupo a `<id>@g.us`. Forzar `s.whatsapp.net` en
// esos casos manda el stanza a un usuario inexistente y nadie suena.
const NON_USER_SERVERS = new Set(['call', 'g.us', 'broadcast', 'newsletter'])

const resolveJidServer = (jid: string, decodedServer: string | undefined): JidServer => {
	if (decodedServer) {
		return decodedServer as JidServer
	}

	return String(jid).endsWith('@lid') ? 'lid' : 's.whatsapp.net'
}

export const toVoipBareJid = (jid: string, jidDecode: JidDecodeFn, jidEncode: JidEncodeFn): string => {
	const decoded = jidDecode(jid)
	if (!decoded?.user) {
		return jid
	}

	return jidEncode(decoded.user, resolveJidServer(jid, decoded.server))
}

export const toVoipCallDeviceJid = (jid: string, jidDecode: JidDecodeFn): string => {
	const decoded = jidDecode(jid)
	if (!decoded?.user) {
		return jid
	}

	const server = resolveJidServer(jid, decoded.server)
	if (NON_USER_SERVERS.has(server)) {
		return `${decoded.user}@${server}`
	}

	if (decoded.device === undefined || decoded.device === null) {
		return `${decoded.user}:0@${server}`
	}

	return `${decoded.user}:${decoded.device}@${server}`
}

const VOIP_USER_SERVERS = new Set(['lid', 'hosted.lid', 's.whatsapp.net', 'hosted', 'c.us'])

const normalizeVoipUserServer = (server: string | undefined): string =>
	server === 'c.us' ? 's.whatsapp.net' : (server ?? '')

/**
 * Lista de dispositivos válida para `startVoipCall`: solo dispositivos del
 * mismo usuario y servidor que el peer (una llamada 1:1 va por LID, así que
 * un dispositivo PN u otro usuario no entra), usuario numérico y dispositivo
 * entero. Antes cualquier JID descubierto se forzaba a `@lid`/`@s.whatsapp.net`
 * tal cual: un dispositivo ajeno o raro quedaba como LID inventado y el motor
 * rechazaba la llamada antes del offer (status 70008). El dispositivo 0 va
 * primero, como en la ruta que ya conecta; tope de 5, como antes.
 * Sin candidatos válidos devuelve [] y el caller decide el fallback `:0`.
 */
export const sanitizeVoipPeerDeviceList = (peerJid: string, deviceJids: string[], jidDecode: JidDecodeFn): string[] => {
	const peer = jidDecode(String(peerJid ?? '').trim())
	const peerServer = normalizeVoipUserServer(peer?.server)
	if (!peer?.user || !/^\d+$/.test(peer.user) || !VOIP_USER_SERVERS.has(peerServer)) {
		return []
	}

	const result = new Set<string>()
	for (const jid of deviceJids ?? []) {
		const value = String(jid ?? '').trim()
		if (!value) {
			continue
		}

		const decoded = jidDecode(value)
		if (!decoded?.user || decoded.user !== peer.user || normalizeVoipUserServer(decoded.server) !== peerServer) {
			continue
		}

		const device = decoded.device
		if (device !== undefined && device !== null && (!Number.isInteger(device) || device < 0 || device > 999)) {
			continue
		}

		result.add(`${peer.user}:0@${peerServer}`)
		if (device !== undefined && device !== null) {
			result.add(`${peer.user}:${device}@${peerServer}`)
		}
	}

	return [...result].slice(0, 5)
}

const hasConcreteDevice = (jid: string, jidDecode: JidDecodeFn): boolean => {
	const decoded = jidDecode(jid)
	return !!decoded?.user && decoded.device !== null && decoded.device !== undefined
}

/**
 * Peer efectivo de un stanza saliente del motor. Si el WASM ya trae un
 * dispositivo concreto (p. ej. `terminate` al dispositivo que no aceptó
 * y `transport` al que aceptó), se respeta tal cual: sustituirlo por el
 * peer mapeado colapsaba ambas rutas y el terminate golpeaba la llamada
 * aceptada. Solo sin dispositivo se usa el mapeo conocido de la llamada.
 */
export const resolveVoipOutboundPeerJid = (
	wasmPeerJid: string,
	mappedPeerJid: string | undefined,
	jidDecode: JidDecodeFn
): string => {
	const peerJid = String(wasmPeerJid ?? '').trim()
	if (!peerJid) {
		return mappedPeerJid ?? peerJid
	}

	if (hasConcreteDevice(peerJid, jidDecode)) {
		return peerJid
	}

	return mappedPeerJid ?? peerJid
}

/**
 * Destino XMPP de un stanza saliente. Fuera del offer también va con
 * dispositivo: pelarlo mandaba terminate/transport al usuario pelón y
 * el servidor no distinguía qué dispositivo debía recibir cada uno.
 * Rutas `@call`/`@g.us` no llevan sufijo (lo resuelve el helper).
 */
export const resolveVoipOutboundRoute = (effectivePeerJid: string, jidDecode: JidDecodeFn): string =>
	toVoipCallDeviceJid(effectivePeerJid, jidDecode)

/**
 * Ruta de un stanza con hijo `destination`. El offer va al usuario pelón
 * (o a `@call` en grupo) y el servidor reparte por destination; pero un
 * `terminate` tras el accept trae en destination el dispositivo que no
 * aceptó, y mandarlo pelón golpeaba la llamada aceptada. Fuera del offer
 * se direcciona al primer destino con dispositivo concreto.
 */
export const resolveVoipDestinationRoute = (
	signalingTag: string,
	peerJid: string,
	destinationJids: string[],
	effectivePeerJid: string,
	jidDecode: JidDecodeFn,
	jidEncode: JidEncodeFn
): string => {
	if (signalingTag === 'offer') {
		return toVoipBareJid(peerJid, jidDecode, jidEncode)
	}

	const target = destinationJids.find(jid => hasConcreteDevice(jid, jidDecode))
	return resolveVoipOutboundRoute(target ?? effectivePeerJid, jidDecode)
}

// Orden de hijos que el servidor exige en el offer de llamada; fuera de
// este orden responde ack 439. El puente muta el offer del WASM
// (reemplaza `enc`, añade `device-identity`) y puede desordenarlo.
const OFFER_CHILD_ORDER: Record<string, number> = {
	privacy: 0,
	audio: 1,
	net: 2,
	capability: 3,
	destination: 4,
	enc: 4,
	encopt: 5,
	'device-identity': 6
}

/** Reordena los hijos del offer al orden exigido, sin tocar contenido. */
export const orderVoipOfferChildren = <T extends { tag: string }>(children: T[]): T[] =>
	children
		.map((child, index) => ({ child, index }))
		.sort((a, b) => {
			const rankA = OFFER_CHILD_ORDER[a.child.tag] ?? 3.5
			const rankB = OFFER_CHILD_ORDER[b.child.tag] ?? 3.5
			return rankA === rankB ? a.index - b.index : rankA - rankB
		})
		.map(entry => entry.child)

type VoipNodeLike = {
	tag: string
	attrs?: Record<string, unknown>
	content?: unknown
}

const voipNodeChildren = (node: VoipNodeLike): VoipNodeLike[] =>
	Array.isArray(node.content) ? (node.content as VoipNodeLike[]) : []

/**
 * Offer ligero (chat de voz): sin `destination`/`enc` y con
 * `group_info` o `silence`. No timbra a nadie y el servidor lo
 * rechazó con ack 439 cuando el puente le añadió `call-creator`
 * de llamada normal; ese offer debe salir como lo emitió el motor.
 */
export const isVoipLightweightOffer = (children: Array<{ tag: string }>): boolean => {
	const tags = new Set(children.map(child => child.tag))
	return !tags.has('destination') && !tags.has('enc') && (tags.has('group_info') || tags.has('silence'))
}

/**
 * Byte final del hijo `capability` del offer. El servidor rechaza con
 * ack 439 el offer cuyo capability termina en 0x07 (versión vieja del
 * motor); el valor aceptado termina en 0x13. El contenido lo genera el
 * WASM y no se puede cambiar en la fuente, así que se reescribe ese
 * único byte al enviar, sin tocar el resto del hijo. Solo se registra
 * longitud y byte final: el contenido no lleva identificadores, pero
 * tampoco aporta nada más al diagnóstico.
 */
export const rewriteVoipCapabilityByte = (
	children: Array<{ tag: string; content?: unknown }>
): { found: boolean; length: number; lastByte: number | null; rewritten: boolean } => {
	const capability = children.find(child => child.tag === 'capability')
	if (!capability || !(capability.content instanceof Uint8Array) || capability.content.length === 0) {
		return { found: !!capability, length: 0, lastByte: null, rewritten: false }
	}

	const bytes = capability.content
	const lastByte = bytes[bytes.length - 1] ?? null
	if (lastByte !== 0x07) {
		return { found: true, length: bytes.length, lastByte, rewritten: false }
	}

	const next = Uint8Array.from(bytes)
	next[next.length - 1] = 0x13
	capability.content = next
	return { found: true, length: bytes.length, lastByte, rewritten: true }
}

const summarizeAttrValues = (attrs: Record<string, unknown> | undefined): Record<string, string> => {
	const summary: Record<string, string> = {}
	for (const [key, value] of Object.entries(attrs ?? {})) {
		const text = String(value ?? '')
		// Solo valores cortos y sin forma de identificador: el resto va
		// como longitud, nunca el valor (JIDs, tokens, candidatos).
		summary[key] = /^[a-z][a-z0-9_-]{0,15}$/.test(text) || /^\d{1,6}$/.test(text) ? text : `<len:${text.length}>`
	}

	return summary
}

const summarizeGroupInfoUsers = (groupInfo: VoipNodeLike): Record<string, unknown> => {
	const users = voipNodeChildren(groupInfo).filter(entry => entry.tag === 'user')
	const userAttrValues: Record<string, string[]> = {}
	for (const user of users) {
		for (const [key, value] of Object.entries(summarizeAttrValues(user.attrs))) {
			const values = userAttrValues[key] ?? (userAttrValues[key] = [])
			if (!values.includes(value) && values.length < 8) {
				values.push(value)
			}
		}
	}

	return { count: users.length, attrKeys: Object.keys(userAttrValues), attrs: userAttrValues }
}

const countCandidateTypes = (node: VoipNodeLike, counts: Record<string, number>): void => {
	const typ = String(node.attrs?.typ ?? node.attrs?.type ?? '').toLowerCase()
	if (node.tag === 'candidate' || typ === 'relay' || typ === 'host' || typ === 'srflx') {
		const kind = typ === 'relay' || typ === 'host' || typ === 'srflx' ? typ : 'other'
		counts[kind] = (counts[kind] ?? 0) + 1
	}

	if (typeof node.content === 'string') {
		for (const kind of ['relay', 'host', 'srflx']) {
			const matches = node.content.match(new RegExp(`typ ${kind}\\b`, 'g'))
			if (matches) {
				counts[kind] = (counts[kind] ?? 0) + matches.length
			}
		}
	}

	for (const child of voipNodeChildren(node)) {
		countCandidateTypes(child, counts)
	}
}

/**
 * Resumen enmascarado de un nodo de señalización: tags, claves de
 * atributos, conteos y tipos de candidato. Sin JIDs, IPs, tokens ni
 * contenido cifrado; sirve para diagnosticar ack 439 y el transport
 * tras el accept sin filtrar identificadores al panel.
 */
export const summarizeVoipSignalingNode = (node: VoipNodeLike): Record<string, unknown> => {
	const children = voipNodeChildren(node)
	const candidates: Record<string, number> = {}
	countCandidateTypes(node, candidates)
	const summary: Record<string, unknown> = {
		tag: node.tag,
		attrKeys: Object.keys(node.attrs ?? {}),
		attrs: summarizeAttrValues(node.attrs),
		childTags: children.map(child => child.tag),
		children: children.length
	}
	if (Object.keys(candidates).length) {
		summary.candidates = candidates
	}

	for (const tag of ['group_info', 'silence']) {
		const child = children.find(entry => entry.tag === tag)
		if (child) {
			const entry: Record<string, unknown> = {
				attrs: summarizeAttrValues(child.attrs),
				childTags: voipNodeChildren(child).map(entry => entry.tag),
				contentLength: typeof child.content === 'string' ? child.content.length : voipNodeChildren(child).length
			}
			if (tag === 'group_info') {
				entry.users = summarizeGroupInfoUsers(child)
			}

			summary[tag] = entry
		}
	}

	return summary
}

const jidServerOf = (jid: string): string => {
	const at = String(jid ?? '').lastIndexOf('@')
	return at >= 0 ? String(jid).slice(at + 1) : ''
}

/**
 * Señalización de llamadas por XMPP sobre el socket de Baileys.
 * `init()` debe llamarse antes de usarla (carga el módulo Baileys y
 * engancha los tokens TC); `attachEngine()` conecta el motor WASM.
 */
export class SignalingBridge {
	private _sock: SocketClient
	private _log: (...args: any[]) => void
	private _baileys: BaileysModule | null = null
	private _voip: WasmEngine | null = null
	private _observedTcTokens = new Map<string, { token: Buffer; timestamp: string }>()
	private _pendingTcTokenWaiters = new Map<string, Array<(token: Buffer) => void>>()
	private _ensuredSignalSessions = new Map<string, number>()
	private _remoteDevicePeerByCallId = new Map<string, string>()
	private _remoteObfuscatedPeerByCallId = new Map<string, string>()
	private _remoteXmppRoutePeerByCallId = new Map<string, string>()
	private _incomingCallPeerById = new Map<string, string>()
	private _incomingOfferContexts = new Map<
		string,
		{
			node: BinaryNode
			child: BinaryNode
			platform: string
			appVersion: string
			epochId: string
			timestamp: string
			offline: boolean
			routedPeerJid: string
			callbackPeerJid: string
			creatorJid: string
			callerPnJid: string
			tcToken?: Buffer
			at: number
		}
	>()
	private _outgoingSignalingQueue: Promise<void> = Promise.resolve()
	private _incomingSignalingQueue: Promise<void> = Promise.resolve()
	private _offerAckWaiters = new Map<string, Array<(ack: VoipOfferAck) => void>>()
	private _recentOfferAcks = new Map<string, { ack: VoipOfferAck; at: number }>()
	private _terminateAckWaiters = new Map<string, Array<(ack: VoipOfferAck) => void>>()
	private _privacyHandler: ((node: BinaryNode) => void) | null = null
	private _chatsUpdateHandler: ((updates: any) => void) | null = null
	private _originalKeysSet: ((data: any) => Promise<any>) | null = null
	private _wrappedKeysSet: ((data: any) => Promise<any>) | null = null

	constructor(config: { sock: SocketClient; logger?: (...args: any[]) => void; debug?: boolean }) {
		this._sock = config.sock
		this._log =
			typeof config.logger === 'function'
				? config.logger
				: config.debug
					? (...args: any[]) => console.log(...args)
					: () => {}
	}

	setSocket(socket: SocketClient): void {
		this._sock = socket
	}

	attachEngine(voip: WasmEngine | null): void {
		this._voip = voip
		if (!voip) {
			// Desconexión: ningún waiter de ack queda colgado esperando
			// un offer que ya no va a confirmarse.
			for (const waiters of this._offerAckWaiters.values()) {
				for (const resolve of waiters) {
					resolve({ error: null, type: null, timedOut: true })
				}
			}

			this._offerAckWaiters.clear()
			this._recentOfferAcks.clear()
			for (const waiters of this._terminateAckWaiters.values()) {
				for (const resolve of waiters) {
					resolve({ error: null, type: null, timedOut: true })
				}
			}

			this._terminateAckWaiters.clear()
		}
	}

	/**
	 * Espera el ack del offer de una llamada. Antes el ack solo se
	 * registraba en el log: un ack 412 del chat de voz no llegaba a
	 * nadie y `callGroup` anunciaba éxito sin lobby. Resuelve (nunca
	 * rechaza) con el código de error, o `timedOut` si no llega.
	 * Si el ack ya llegó antes de registrar la espera, devuelve el
	 * guardado: el motor puede emitir el offer antes de que el caller
	 * alcance a esperar.
	 */
	waitForOfferAck(callId: string, timeoutMs: number = ACK_TIMEOUT_MS): Promise<VoipOfferAck> {
		const recent = this._recentOfferAcks.get(callId)
		if (recent && Date.now() - recent.at < ACK_TIMEOUT_MS) {
			return Promise.resolve(recent.ack)
		}

		return new Promise<VoipOfferAck>(resolve => {
			let settled = false
			const finish = (ack: VoipOfferAck): void => {
				if (settled) {
					return
				}

				settled = true
				clearTimeout(timer)
				const waiters = this._offerAckWaiters.get(callId)
				if (waiters) {
					const index = waiters.indexOf(finish)
					if (index >= 0) {
						waiters.splice(index, 1)
					}

					if (!waiters.length) {
						this._offerAckWaiters.delete(callId)
					}
				}

				resolve(ack)
			}

			const timer = setTimeout(() => {
				this._log('[RTC OFFER ACK TIMEOUT]', { timeoutMs })
				finish({ error: null, type: null, timedOut: true })
			}, timeoutMs)
			if (typeof timer.unref === 'function') {
				timer.unref()
			}

			const waiters = this._offerAckWaiters.get(callId) ?? []
			waiters.push(finish)
			this._offerAckWaiters.set(callId, waiters)
		})
	}

	private _notifyOfferAck(callId: string, ack: VoipOfferAck): void {
		if (!callId) {
			return
		}

		this._recentOfferAcks.set(callId, { ack, at: Date.now() })
		// Poda: solo importan los acks recientes de llamadas vivas.
		for (const [id, entry] of this._recentOfferAcks) {
			if (Date.now() - entry.at >= ACK_TIMEOUT_MS) {
				this._recentOfferAcks.delete(id)
			}
		}

		const waiters = this._offerAckWaiters.get(callId)
		if (waiters) {
			this._offerAckWaiters.delete(callId)
			for (const resolve of waiters) {
				resolve(ack)
			}
		}
	}

	/**
	 * Espera el ack del `terminate` de una llamada. Sin esto, colgar
	 * emitía `ended` al instante, el caller desconectaba el cliente y
	 * el worker WASM moría antes de emitir el stanza: el peer quedaba
	 * en «Reconectando…» y la llamada nunca cortaba de su lado.
	 * Resuelve (nunca rechaza). Solo cuenta un ack posterior a esta
	 * espera: el caller la registra antes de endCall, y un ack
	 * cacheado podía ser el de un terminate previo a conectar (a
	 * otro dispositivo), dando el colgado por confirmado sin que
	 * el terminate final saliera.
	 */
	waitForTerminateAck(callId: string, timeoutMs = 4000): Promise<VoipOfferAck> {
		this._log('[RTC TERMINATE ACK WAIT]', { timeoutMs })

		return new Promise<VoipOfferAck>(resolve => {
			let settled = false
			const finish = (ack: VoipOfferAck): void => {
				if (settled) {
					return
				}

				settled = true
				clearTimeout(timer)
				const waiters = this._terminateAckWaiters.get(callId)
				if (waiters) {
					const index = waiters.indexOf(finish)
					if (index >= 0) {
						waiters.splice(index, 1)
					}

					if (!waiters.length) {
						this._terminateAckWaiters.delete(callId)
					}
				}

				resolve(ack)
			}

			const timer = setTimeout(() => {
				this._log('[RTC TERMINATE ACK TIMEOUT]', { timeoutMs })
				finish({ error: null, type: null, timedOut: true })
			}, timeoutMs)
			if (typeof timer.unref === 'function') {
				timer.unref()
			}

			const waiters = this._terminateAckWaiters.get(callId) ?? []
			waiters.push(finish)
			this._terminateAckWaiters.set(callId, waiters)
		})
	}

	private _notifyTerminateAck(callId: string, ack: VoipOfferAck): void {
		if (!callId) {
			return
		}

		this._log('[RTC TERMINATE ACK]', {
			error: ack.error ?? null,
			type: ack.type ?? null,
			timedOut: !!ack.timedOut,
			waiters: this._terminateAckWaiters.get(callId)?.length ?? 0
		})

		const waiters = this._terminateAckWaiters.get(callId)
		if (waiters) {
			this._terminateAckWaiters.delete(callId)
			for (const resolve of waiters) {
				resolve(ack)
			}
		}
	}

	async init(): Promise<void> {
		this._baileys = await loadBaileys()
		if (this._sock.authState?.keys?.set) {
			const originalKeysSet = this._sock.authState.keys.set.bind(this._sock.authState.keys)
			this._originalKeysSet = originalKeysSet
			this._wrappedKeysSet = async (data: any) => {
				const result = await originalKeysSet(data)
				const tcTokens = (data?.tctoken ?? {}) as Record<string, any>
				for (const [jid, entry] of Object.entries(tcTokens)) {
					if (entry?.token instanceof Uint8Array && entry.token.length > 0) {
						this._rememberTcToken(jid, entry.token, entry.timestamp)
					}
				}

				return result
			}

			this._sock.authState.keys.set = this._wrappedKeysSet
		}

		if (this._sock.ev?.on) {
			this._chatsUpdateHandler = (updates: any) => {
				for (const update of updates || []) {
					if (update?.id && update?.tcToken instanceof Uint8Array && update.tcToken.length > 0) {
						this._log('[RTC TC TOKEN FROM CHATS.UPDATE]', {
							length: update.tcToken.length
						})
						this._rememberTcToken(update.id, update.tcToken, String(Math.floor(Date.now() / 1000)))
					}
				}
			}

			this._sock.ev.on('chats.update', this._chatsUpdateHandler)
		}

		if (this._sock.ws?.on) {
			const handlePrivacyNotification = (node: BinaryNode): void => {
				try {
					if (node?.attrs?.type !== 'privacy_token') {
						return
					}

					this._processPrivacyTokenNotification(node)
				} catch (err: any) {
					this._log('[RTC RAW PRIVACY TOKEN ERROR]', err?.message || err)
				}
			}

			this._privacyHandler = handlePrivacyNotification
			this._sock.ws.on('CB:notification,type:privacy_token', handlePrivacyNotification)
			this._sock.ws.on('CB:notification', handlePrivacyNotification)
		}
	}

	/**
	 * Quita todo lo que `init()` enganchó en el socket compartido.
	 * Sin esto cada llamada dejaba listeners y un wrapper de
	 * `keys.set` más sobre el socket del bot: se acumulaban por
	 * llamada y seguían procesando notificaciones/chats tras colgar.
	 */
	dispose(): void {
		const count = (emitter: any, event: string): number => {
			try {
				return typeof emitter?.listenerCount === 'function' ? emitter.listenerCount(event) : -1
			} catch {
				return -1
			}
		}

		const before = {
			privacy: count(this._sock.ws, 'CB:notification'),
			privacyTyped: count(this._sock.ws, 'CB:notification,type:privacy_token'),
			chatsUpdate: count(this._sock.ev, 'chats.update'),
			hadPrivacyHandler: !!this._privacyHandler,
			hadChatsUpdateHandler: !!this._chatsUpdateHandler,
			hadKeysWrapper: !!this._wrappedKeysSet
		}

		this.attachEngine(null)
		try {
			if (this._privacyHandler) {
				this._sock.ws?.off?.('CB:notification,type:privacy_token', this._privacyHandler)
				this._sock.ws?.off?.('CB:notification', this._privacyHandler)
			}
		} catch {}

		this._privacyHandler = null
		try {
			if (this._chatsUpdateHandler) {
				this._sock.ev?.off?.('chats.update', this._chatsUpdateHandler)
			}
		} catch {}

		this._chatsUpdateHandler = null
		try {
			// Solo restaurar si el wrapper vivo sigue siendo el nuestro:
			// otro cliente posterior pudo envolver encima.
			if (this._wrappedKeysSet && this._originalKeysSet && this._sock.authState?.keys?.set === this._wrappedKeysSet) {
				this._sock.authState.keys.set = this._originalKeysSet
			}
		} catch {}

		this._wrappedKeysSet = null
		this._originalKeysSet = null
		this._pendingTcTokenWaiters.clear()
		this._log('[RTC SIGNALING DISPOSE]', {
			before,
			after: {
				privacy: count(this._sock.ws, 'CB:notification'),
				privacyTyped: count(this._sock.ws, 'CB:notification,type:privacy_token'),
				chatsUpdate: count(this._sock.ev, 'chats.update')
			}
		})
	}

	sendSignaling(peerJid: string, callId: string, xmlPayload: Uint8Array): void {
		this._outgoingSignalingQueue = this._outgoingSignalingQueue
			.then(() => this._doSendSignaling(peerJid, callId, xmlPayload))
			.catch(err => {
				this._log('[RTC SIGNALING ERROR]', err?.stack || err?.message || err)
			})
	}

	processIncomingCall(node: BinaryNode, voip: WasmEngine, activeCallId: string): Promise<void> {
		// Devuelve la promesa de la cola: el autoresponder espera a
		// que el offer entre al motor antes de accept/reject.
		this._incomingSignalingQueue = this._incomingSignalingQueue
			.then(() => {
				if (!voip || (typeof voip.isInitialized === 'function' && !voip.isInitialized())) {
					return
				}

				return this._doProcessIncomingCall(node, voip, activeCallId)
			})
			.catch(err => {
				this._log('[RTC INCOMING CALL ERROR]', err?.stack || err?.message || err)
			})
		return this._incomingSignalingQueue
	}

	/**
	 * Reingiere el offer guardado con otra variante de stanza/peer.
	 * Solo si la variante anterior no produjo ReceivedCall: el motor
	 * descarta en silencio y el offer sigue válido mientras timbra.
	 */
	reingestIncomingOffer(callId: string, voip: WasmEngine, variant: VoipIncomingOfferVariant): Promise<boolean> {
		const queued = this._incomingSignalingQueue
			.then(() => {
				const context = this._incomingOfferContexts.get(callId)
				if (!context || Date.now() - context.at > 60000) {
					return false
				}

				if (!voip || (typeof voip.isInitialized === 'function' && !voip.isInitialized())) {
					return false
				}

				const baileys = this._requireBaileys()
				const payloadNode = buildVoipIncomingVariant(context.node, context.child, variant)
				const bareCreator = this._toBareJid(context.creatorJid || context.callbackPeerJid)
				const bareCallerPn = context.callerPnJid ? this._toBareJid(context.callerPnJid) : ''
				const peerJid =
					variant === 2 || variant === 5
						? bareCreator || context.routedPeerJid
						: variant === 3
							? bareCallerPn || bareCreator || context.routedPeerJid
							: variant === 6
								? bareCallerPn
									? this._toCallDeviceJid(bareCallerPn)
									: context.routedPeerJid
								: context.routedPeerJid
				this._log('[RTC OFFER PEER]', {
					variant,
					peerServer: jidServerOf(peerJid),
					peerHasDevice: this._hasConcreteDevice(peerJid),
					tcTokenLength: context.tcToken?.length ?? 0
				})
				voip.handleSignalingOffer({
					payload: Buffer.from(baileys.encodeBinaryNode(payloadNode)).toString('base64'),
					peerPlatform: context.platform || '0',
					peerAppVersion: context.appVersion,
					epochId: context.epochId,
					timestamp: context.timestamp,
					isOffline: context.offline,
					isOfferNotContact: false,
					peerJid,
					tcToken: context.tcToken
				})
				return true
			})
			.catch(err => {
				this._log('[RTC OFFER VARIANT ERROR]', { variant, message: err?.message || String(err) })
				return false
			})
		this._incomingSignalingQueue = queued.then(() => undefined)
		return queued
	}

	clearIncomingOfferContext(callId: string): void {
		this._incomingOfferContexts.delete(callId)
	}

	processIncomingReceipt(node: BinaryNode, voip: WasmEngine, activeCallId: string): void {
		this._incomingSignalingQueue = this._incomingSignalingQueue
			.then(() => {
				if (!voip || (typeof voip.isInitialized === 'function' && !voip.isInitialized())) {
					return
				}

				return this._doProcessIncomingReceipt(node, voip, activeCallId)
			})
			.catch(err => {
				this._log('[RTC INCOMING RECEIPT ERROR]', err?.stack || err?.message || err)
			})
	}

	async requestTcToken(jid: string): Promise<Buffer | undefined> {
		const userJid = this._toBareJid(jid)
		const cached = await this._getTcToken(userJid)
		if (cached?.length) {
			return cached
		}

		const waiter = this._waitForTcToken(userJid, TC_TOKEN_REQUEST_TIMEOUT_MS)
		// Sin volcar la respuesta: trae JIDs y el token. Solo el conteo.
		const logResponse = (label: string, response: unknown): void => {
			this._log(`[RTC TC TOKEN RESPONSE:${label}]`, {
				tokens: this._findTcTokenNodes(response).length
			})
		}

		const tryReadResponse = async (label: string, response: unknown): Promise<Buffer | null> => {
			logResponse(label, response)
			const tokenNodes = this._findTcTokenNodes(response)
			for (const tokenNode of tokenNodes) {
				const content = tokenNode?.content
				if (content instanceof Uint8Array && content.length > 0) {
					const token = Buffer.from(content)
					const timestamp = String(tokenNode.attrs?.t ?? Math.floor(Date.now() / 1000))
					await this._storeTcToken(userJid, token, timestamp)
					return token
				}
			}

			return null
		}

		const attempts: Array<{ label: string; run: () => Promise<unknown> }> = []
		if (typeof this._sock.getPrivacyTokens === 'function') {
			attempts.push({
				label: 'getPrivacyTokens',
				run: () => this._sock.getPrivacyTokens([userJid])
			})
		}

		attempts.push({
			label: 'privacy-set-with-t',
			run: () =>
				this._sock.query({
					tag: 'iq',
					attrs: {
						to: S_WHATSAPP_NET,
						type: 'set',
						xmlns: 'privacy',
						id: this._sock.generateMessageTag()
					},
					content: [
						{
							tag: 'tokens',
							attrs: {},
							content: [
								{
									tag: 'token',
									attrs: {
										jid: userJid,
										t: String(Math.floor(Date.now() / 1000)),
										type: 'trusted_contact'
									}
								}
							]
						}
					]
				})
		})
		attempts.push({
			label: 'privacy-set-no-t',
			run: () =>
				this._sock.query({
					tag: 'iq',
					attrs: {
						to: S_WHATSAPP_NET,
						type: 'set',
						xmlns: 'privacy',
						id: this._sock.generateMessageTag()
					},
					content: [
						{
							tag: 'tokens',
							attrs: {},
							content: [
								{
									tag: 'token',
									attrs: {
										jid: userJid,
										type: 'trusted_contact'
									}
								}
							]
						}
					]
				})
		})
		for (const attempt of attempts) {
			try {
				const response = await attempt.run()
				const token = await tryReadResponse(attempt.label, response)
				if (token?.length) {
					return token
				}
			} catch (err: any) {
				this._log(`[RTC TC TOKEN REQUEST ERROR:${attempt.label}]`, err?.stack || err?.message || err)
			}

			const stored = await this._getTcToken(userJid)
			if (stored?.length) {
				return stored
			}

			const waited = await Promise.race([
				waiter,
				new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 2500))
			])
			if (waited?.length) {
				return waited
			}
		}

		const waited = await waiter
		if (waited?.length) {
			return waited
		}

		return this._getTcToken(userJid)
	}

	async ensureTcToken(...jids: string[]): Promise<Buffer | undefined> {
		const uniqueJids = [...new Set(jids.map(jid => this._toBareJid(String(jid ?? '').trim())).filter(Boolean))]
		for (const jid of uniqueJids) {
			const cached = await this._getTcToken(jid)
			if (cached?.length) {
				return cached
			}
		}

		for (const jid of uniqueJids) {
			const fetched = await this.requestTcToken(jid)
			if (fetched?.length) {
				return fetched
			}
		}

		return undefined
	}

	async discoverPeerDevices(peerJid: string): Promise<string[]> {
		const bareJid = this._toBareJid(peerJid)
		const baileys = this._requireBaileys()
		const { jidDecode } = baileys
		const decoded = jidDecode(bareJid)
		if (!decoded?.user) {
			return [bareJid]
		}

		const server = normalizeVoipUserServer(decoded.server)
		if (!VOIP_USER_SERVERS.has(server) || !/^\d+$/.test(decoded.user)) {
			return [bareJid]
		}

		const attempts: Array<[string, boolean, boolean]> = [
			[bareJid, false, false],
			[bareJid, true, false],
			[bareJid, false, true],
			[bareJid, true, true]
		]
		for (const [jid, useCache, ignoreZeroDevices] of attempts) {
			try {
				const devices = await this._sock.getUSyncDevices?.([jid], useCache, ignoreZeroDevices)
				const jids: string[] = []
				for (const device of devices || []) {
					if (!device) {
						continue
					}

					if (typeof device === 'string') {
						jids.push(device)
						continue
					}

					if (device.jid) {
						jids.push(device.jid)
						continue
					}

					const user = device.user || decoded.user
					const dev = device.device
					if (user && dev !== undefined && dev !== null) {
						jids.push(`${user}:${dev}@${server}`)
					}
				}

				const list = this._normalizeStartCallPeerList(bareJid, jids)
				if (list.length) {
					this._log('[RTC DEVICES]', { peerServer: server, devices: list.length })
					return list
				}
			} catch (err: any) {
				this._log('[RTC DEVICES ERROR]', err?.message || err)
			}
		}

		const fallback = [`${decoded.user}:0@${server}`]
		this._log('[RTC DEVICES FALLBACK]', { peerServer: server, devices: fallback.length })
		return fallback
	}

	async ensureSessionsForPeers(jids: string[]): Promise<void> {
		const targets = this._expandSignalSessionTargets(jids)
		if (targets.length) {
			await this._ensureSignalSessions(targets, true)
		}
	}

	async resolveLid(jid: string): Promise<string | undefined> {
		const bare = this._toBareJid(String(jid || '').trim())
		if (!bare) {
			return undefined
		}

		if (bare.endsWith('@lid')) {
			return bare
		}

		try {
			const mapped = await this._sock.signalRepository?.lidMapping?.getLIDForPN?.(bare)
			if (mapped) {
				return this._toBareJid(mapped)
			}
		} catch {}

		try {
			const stored = await this._getStoredLidForPn(bare)
			if (stored) {
				return stored
			}
		} catch {}

		const resolved = await this._resolveLidViaUSync(bare)
		if (resolved) {
			await this._storeLidPnMapping(resolved, bare)
			return resolved
		}

		return undefined
	}

	async issueTcToken(jid: string): Promise<boolean> {
		const userJid = this._toBareJid(jid)
		const issuedAt = Math.floor(Date.now() / 1000)
		try {
			await this._sock.query({
				tag: 'iq',
				attrs: {
					to: S_WHATSAPP_NET,
					type: 'set',
					xmlns: 'privacy',
					id: this._sock.generateMessageTag()
				},
				content: [
					{
						tag: 'tokens',
						attrs: {},
						content: [
							{
								tag: 'token',
								attrs: {
									jid: userJid,
									t: String(issuedAt),
									type: 'trusted_contact'
								}
							}
						]
					}
				]
			})
			return true
		} catch (err: any) {
			this._log('[RTC ISSUE TC TOKEN ERROR]', err?.message || err)
			return false
		}
	}

	getRemoteDeviceJid(callId: string): string | undefined {
		return this._remoteDevicePeerByCallId.get(callId)
	}

	private _requireBaileys(): BaileysModule {
		if (!this._baileys) {
			throw new Error('SignalingBridge needs init() first: the Baileys module is not loaded yet.')
		}

		return this._baileys
	}

	private async _resolveLidViaUSync(pnJid: string): Promise<string | undefined> {
		if (typeof this._sock.executeUSyncQuery !== 'function') {
			return undefined
		}

		const { USyncQuery, USyncUser } = this._requireBaileys()
		if (!USyncQuery || !USyncUser) {
			return undefined
		}

		const query = new USyncQuery().withContext('message').withLIDProtocol()
		query.withUser(new USyncUser().withId(pnJid))
		try {
			const result = await this._sock.executeUSyncQuery(query)
			const row = (result?.list || []).find((item: any) => item?.id === pnJid || item?.lid)
			const lid = this._normalizeLid(row?.lid)
			if (lid) {
				this._log('[RTC LID RESOLVED]', { pn: pnJid, lid })
				return lid
			}
		} catch (err: any) {
			this._log('[RTC RESOLVE LID USYNC ERROR]', err?.message || err)
		}

		return undefined
	}

	private _normalizeLid(value: unknown): string | undefined {
		const raw = String(value || '').trim()
		if (!raw) {
			return undefined
		}

		if (raw.endsWith('@lid')) {
			return this._toBareJid(raw)
		}

		if (raw.endsWith('@hosted.lid')) {
			return this._toBareJid(raw)
		}

		if (/^\d+$/.test(raw)) {
			return `${raw}@lid`
		}

		return raw.includes('@') ? this._toBareJid(raw) : `${raw}@lid`
	}

	private async _getStoredLidForPn(pnJid: string): Promise<string | undefined> {
		const baileys = this._requireBaileys()
		const decoded = baileys.jidDecode(pnJid)
		if (!decoded?.user || !this._sock.authState?.keys?.get) {
			return undefined
		}

		const stored = await this._sock.authState.keys.get('lid-mapping', [decoded.user])
		const lidUser = stored?.[decoded.user]
		if (!lidUser) {
			return undefined
		}

		return this._normalizeLid(String(lidUser))
	}

	private async _storeLidPnMapping(lidJid: string, pnJid: string): Promise<void> {
		const normalizedLid = this._normalizeLid(lidJid)
		const normalizedPn = this._toBareJid(pnJid)
		if (!normalizedLid || !normalizedPn) {
			return
		}

		try {
			await this._sock.signalRepository?.lidMapping?.storeLIDPNMappings?.([{ lid: normalizedLid, pn: normalizedPn }])
		} catch {}

		const baileys = this._requireBaileys()
		const pnDecoded = baileys.jidDecode(normalizedPn)
		const lidDecoded = baileys.jidDecode(normalizedLid)
		if (!pnDecoded?.user || !lidDecoded?.user || !this._sock.authState?.keys?.set) {
			return
		}

		try {
			await this._sock.authState.keys.set({
				'lid-mapping': {
					[pnDecoded.user]: lidDecoded.user,
					[`${lidDecoded.user}_reverse`]: pnDecoded.user
				}
			})
		} catch {}
	}

	private async _doSendSignaling(peerJid: string, callId: string, xmlPayload: Uint8Array): Promise<void> {
		const baileys = this._requireBaileys()
		const { decodeBinaryNode, getBinaryNodeChild } = baileys
		const rawPayload = Buffer.from(xmlPayload)
		let voipNode: BinaryNode
		try {
			voipNode = await decodeBinaryNode(Buffer.concat([Buffer.from([0]), rawPayload]))
		} catch {
			voipNode = await decodeBinaryNode(rawPayload)
		}

		const signalingTag = String(voipNode.tag)
		const effectivePeerJid = this._resolveOutboundPeerJid(callId, peerJid)
		this._log('[RTC SIGNALING OUT]', {
			tag: signalingTag,
			peerServer: jidServerOf(peerJid),
			effectivePeerServer: jidServerOf(effectivePeerJid),
			hasEffectivePeer: !!effectivePeerJid
		})
		const lightweightOffer = signalingTag === 'offer' && isVoipLightweightOffer(getNodeChildren(voipNode))
		const capability = signalingTag === 'offer' ? rewriteVoipCapabilityByte(getNodeChildren(voipNode)) : undefined
		if (signalingTag === 'offer' || signalingTag === 'transport') {
			this._log(`[RTC ${signalingTag.toUpperCase()} OUT]`, {
				...summarizeVoipSignalingNode(voipNode),
				lightweight: lightweightOffer,
				hasCallCreator: !!voipNode.attrs['call-creator'],
				...(capability ? { capability } : {})
			})
		}

		if (signalingTag === 'offer' && !lightweightOffer && !voipNode.attrs['call-creator']) {
			const selfCreator =
				this._sock.authState?.creds?.me?.lid ||
				this._sock.authState?.creds?.me?.lidJid ||
				this._sock.authState?.creds?.me?.id ||
				this._sock.user?.lid ||
				this._sock.user?.id ||
				this._sock.user?.jid
			if (selfCreator) {
				voipNode.attrs['call-creator'] = this._toBareJid(selfCreator)
			}
		}

		const destination = getBinaryNodeChild(voipNode, 'destination')
		if (destination) {
			const destinations = getNodeChildren(destination)
			const destinationJids = destinations.map(node => String(node.attrs.jid ?? '').trim()).filter(Boolean)
			const sessionTargets = this._expandSignalSessionTargets(destinationJids)
			if (sessionTargets.length) {
				await this._ensureSignalSessions(sessionTargets, signalingTag === 'offer')
			}

			const rootEnc = getBinaryNodeChild(voipNode, 'enc')
			const encCount = parseCountAttr(rootEnc?.attrs.count)
			let includeDeviceIdentity = false
			for (const destNode of destinations) {
				const targetJid = String(destNode.attrs.jid ?? '').trim()
				const destEnc = getBinaryNodeChild(destNode, 'enc')
				if (!targetJid || !destEnc || !(destEnc.content instanceof Uint8Array)) {
					continue
				}

				try {
					const encrypted = await this._encryptCallKey(targetJid, destEnc.content, encCount)
					includeDeviceIdentity = includeDeviceIdentity || encrypted.shouldIncludeDeviceIdentity
					// Reemplazar solo el `enc`, conservando el resto de hijos
					// del destino y su orden: borrarlos puede dar ack 439.
					replaceNodeChild(destNode, 'enc', encrypted.encNode)
				} catch (err: any) {
					this._log('[RTC ENCRYPT DEST ERROR]', err?.message || err)
					for (const destinationNode of destinations) {
						removeNodeChildrenByTag(destinationNode, 'enc')
					}

					break
				}
			}

			if (includeDeviceIdentity) {
				this._appendDeviceIdentity(voipNode)
			}

			this._orderAndLogOfferChildren(voipNode, destinations.length)
			await this._sendCallStanza(
				resolveVoipDestinationRoute(
					signalingTag,
					peerJid,
					destinationJids,
					effectivePeerJid,
					baileys.jidDecode,
					baileys.jidEncode
				),
				voipNode,
				signalingTag,
				effectivePeerJid,
				peerJid,
				callId
			)
			return
		}

		if (signalingTag === 'offer' || signalingTag === 'enc_rekey') {
			const enc = getBinaryNodeChild(voipNode, 'enc')
			if (enc && enc.content instanceof Uint8Array) {
				const targetJid = this._toCallDeviceJid(effectivePeerJid)
				const encrypted = await this._encryptCallKey(targetJid, enc.content, parseCountAttr(enc.attrs.count))
				replaceNodeChild(voipNode, 'enc', encrypted.encNode)
				if (encrypted.shouldIncludeDeviceIdentity) {
					this._appendDeviceIdentity(voipNode)
				}

				if (signalingTag === 'offer') {
					this._orderAndLogOfferChildren(voipNode, 0)
				}

				await this._sendCallStanza(targetJid, voipNode, signalingTag, effectivePeerJid, peerJid, callId)
				return
			}
		}

		if (signalingTag === 'offer') {
			this._orderAndLogOfferChildren(voipNode, 0)
		}

		const routeTo = resolveVoipOutboundRoute(effectivePeerJid, baileys.jidDecode)
		await this._sendCallStanza(routeTo, voipNode, signalingTag, effectivePeerJid, peerJid, callId)
	}

	// Ordena los hijos del offer y registra solo tags/conteos (sin JIDs
	// ni contenido cifrado) para diagnosticar un ack 439 con evidencia.
	private _orderAndLogOfferChildren(voipNode: BinaryNode, destinationCount: number): void {
		// El offer ligero sale intacto: reordenarlo no aporta y cualquier
		// mutación es sospechosa frente al ack 439 del chat de voz.
		if (isVoipLightweightOffer(getNodeChildren(voipNode))) {
			this._log('[RTC OFFER CHILDREN]', {
				tags: getNodeChildren(voipNode).map(child => child.tag),
				destinations: destinationCount,
				lightweight: true
			})
			return
		}

		const ordered = orderVoipOfferChildren(getNodeChildren(voipNode))
		setNodeChildren(voipNode, ordered)
		this._log('[RTC OFFER CHILDREN]', {
			tags: ordered.map(child => child.tag),
			destinations: destinationCount
		})
	}

	private async _sendCallStanza(
		routeTo: string,
		voipNode: BinaryNode,
		signalingTag: string,
		effectivePeerJid: string,
		callbackPeerJid: string,
		callId = ''
	): Promise<void> {
		if (!routeTo) {
			this._log('[RTC SEND CALL STANZA NO ROUTE]', { tag: signalingTag })
			if (signalingTag === 'terminate') {
				this._notifyTerminateAck(callId, { error: null, type: null, timedOut: true })
			}

			return
		}

		const stanzaId = this._sock.generateMessageTag()
		this._log('[RTC SEND CALL STANZA]', {
			tag: signalingTag,
			toServer: jidServerOf(routeTo),
			toHasDevice: hasConcreteDevice(routeTo, this._requireBaileys().jidDecode),
			peerServer: jidServerOf(effectivePeerJid),
			peerHasDevice: hasConcreteDevice(effectivePeerJid, this._requireBaileys().jidDecode)
		})
		// Registrar la espera ANTES de enviar: el ack puede llegar en
		// ~130 ms y registrarla después lo perdía (sin log, sin
		// confirmación y con la llamada cortando por timeout).
		const ackPromise =
			typeof this._sock.waitForMessage === 'function' ? this._sock.waitForMessage(stanzaId, ACK_TIMEOUT_MS) : null
		await this._sock.sendNode({
			tag: 'call',
			attrs: { to: routeTo, id: stanzaId },
			content: [voipNode]
		})
		void (async () => {
			try {
				if (!ackPromise) {
					this._log('[RTC CALL ACK] waitForMessage not available')
					return
				}

				const ackNode = await ackPromise
				this._log('[RTC CALL ACK]', {
					tag: signalingTag,
					toServer: jidServerOf(routeTo),
					error: ackNode?.attrs?.error ?? null,
					type: ackNode?.attrs?.type ?? null,
					...(String(ackNode?.attrs?.error ?? '') === '412'
						? {
								hint: '412 precondition: offer ligero rechazado; revisar attrs/group_info del OFFER OUT'
							}
						: {})
				})
				if (signalingTag === 'offer') {
					// El ack deja de ser solo log: quien espera la
					// confirmación del chat de voz se entera aquí,
					// también si el ack trae error (p. ej. 412).
					this._notifyOfferAck(callId, {
						error: ackNode?.attrs?.error ?? null,
						type: ackNode?.attrs?.type ?? null,
						...(ackNode ? {} : { timedOut: true })
					})
				}

				if (signalingTag === 'terminate') {
					this._notifyTerminateAck(callId, {
						error: ackNode?.attrs?.error ?? null,
						type: ackNode?.attrs?.type ?? null,
						...(ackNode ? {} : { timedOut: true })
					})
				}

				if (!ackNode || !this._voip) {
					return
				}

				if (typeof this._voip.isInitialized === 'function' && !this._voip.isInitialized()) {
					return
				}

				const baileys = this._requireBaileys()
				const { encodeBinaryNode } = baileys
				const ackPayload = Buffer.from(encodeBinaryNode(ackNode)).toString('base64')
				const tcToken = await this.ensureTcToken(effectivePeerJid, callbackPeerJid)
				try {
					this._voip.handleSignalingAck({
						payload: ackPayload,
						ackError: ackNode.attrs?.error ?? '0',
						msgType: ackNode.attrs?.type ?? signalingTag,
						peerJid: effectivePeerJid,
						extraData: tcToken
					})
				} catch (err: any) {
					this._log('[RTC HANDLE ACK ERROR]', err?.message || err)
				}
			} catch (err: any) {
				this._log('[RTC WAIT ACK ERROR]', err?.message || err)
				if (signalingTag === 'offer') {
					this._notifyOfferAck(callId, { error: null, type: null, timedOut: true })
				}

				if (signalingTag === 'terminate') {
					this._notifyTerminateAck(callId, { error: null, type: null, timedOut: true })
				}
			}
		})()
	}

	private async _doProcessIncomingCall(node: BinaryNode, voip: WasmEngine, activeCallId: string): Promise<void> {
		const baileys = this._requireBaileys()
		const { getAllBinaryNodeChildren, getBinaryNodeChild, encodeBinaryNode } = baileys
		const voipChild = getAllBinaryNodeChildren(node)[0]
		if (!voipChild) {
			return
		}

		const incomingCallId = String(voipChild.attrs['call-id'] ?? voipChild.attrs.call_id ?? '')
		const callIdForRouting = incomingCallId || activeCallId
		if (activeCallId && incomingCallId && incomingCallId !== activeCallId) {
			return
		}

		const senderDeviceJid =
			String(voipChild.attrs.participant ?? '') ||
			String(node.attrs.participant ?? '') ||
			String(node.attrs.from ?? '') ||
			String(voipChild.attrs['call-creator'] ?? '')
		const callbackPeerJid = String(node.attrs.from ?? '') || senderDeviceJid
		// El motor espera la plataforma como texto tal cual viene en la
		// stanza (p. ej. "android"); convertirla con Number() daba NaN
		// y el offer se descartaba en silencio sin ReceivedCall.
		const platform = String(voipChild.attrs.platform ?? node.attrs.platform ?? '').trim()
		const appVersion = voipChild.attrs.version ?? node.attrs.version ?? ''
		const epochId = voipChild.attrs.e ?? node.attrs.e ?? '0'
		const timestamp = voipChild.attrs.t ?? node.attrs.t ?? '0'
		const offline = !!(voipChild.attrs.offline ?? node.attrs.offline)
		if (voipChild.tag === 'transport' || voipChild.tag === 'offer') {
			const encChild = getBinaryNodeChild(voipChild, 'enc')
			// Log compacto primero: el resumen largo se truncaba en el
			// archivo de debug y se perdían platform/enc justo al final.
			this._log(`[RTC ${String(voipChild.tag).toUpperCase()} INGEST]`, {
				platform: platform.replace(/[^a-z0-9._-]/gi, '').slice(0, 24) || null,
				version:
					String(appVersion)
						.replace(/[^a-z0-9._-]/gi, '')
						.slice(0, 24) || null,
				hasEpoch: epochId !== '0',
				hasTimestamp: timestamp !== '0',
				parentAttrKeys: Object.keys(node.attrs ?? {}),
				fromServer: jidServerOf(callbackPeerJid),
				creatorServer: jidServerOf(String(voipChild.attrs['call-creator'] ?? '')),
				hasCallerPn: !!voipChild.attrs.caller_pn,
				encType: encChild?.attrs?.type ?? null,
				encLength: encChild?.content instanceof Uint8Array ? encChild.content.length : null,
				childTags: getAllBinaryNodeChildren(voipChild).map(child => child.tag),
				destinationCount: getAllBinaryNodeChildren(voipChild).filter(child => child.tag === 'destination').length,
				offerAttrKeys: Object.keys(voipChild.attrs ?? {})
			})
		}

		let usableNode = voipChild
		if (getBinaryNodeChild(voipChild, 'enc')) {
			usableNode = await this._maybeDecryptEnc(voipChild, [
				senderDeviceJid,
				callbackPeerJid,
				String(voipChild.attrs['call-creator'] ?? ''),
				String(voipChild.attrs.caller_pn ?? '')
			])
		}

		// Offer: stanza completa. Resto (transport/terminate/ack):
		// hijo tal cual, que es lo que ya funciona en llamada activa.
		const payloadNode = usableNode.tag === 'offer' ? buildVoipIncomingStanza(node, usableNode) : usableNode
		const b64 = Buffer.from(encodeBinaryNode(payloadNode)).toString('base64')
		const storedPeerJid = callIdForRouting ? this._incomingCallPeerById.get(callIdForRouting) : undefined
		let mappedRemoteDeviceJid = callIdForRouting ? this._remoteDevicePeerByCallId.get(callIdForRouting) : undefined
		if (callIdForRouting && (callbackPeerJid || senderDeviceJid)) {
			this._remoteXmppRoutePeerByCallId.set(callIdForRouting, callbackPeerJid || senderDeviceJid)
			const hinted = this._pickConcreteRouteHint(senderDeviceJid, callbackPeerJid)
			if (hinted && hinted !== mappedRemoteDeviceJid) {
				mappedRemoteDeviceJid = hinted
				this._remoteDevicePeerByCallId.set(callIdForRouting, hinted)
			}
		}

		const routedPeerJid =
			usableNode.tag === 'offer'
				? this._preferDeviceRouteJid(senderDeviceJid, callbackPeerJid, storedPeerJid)
				: this._preferOrderedRouteJid(mappedRemoteDeviceJid, storedPeerJid, senderDeviceJid, callbackPeerJid)
		if (callIdForRouting && routedPeerJid) {
			this._incomingCallPeerById.set(callIdForRouting, routedPeerJid)
		}

		const tcToken = await this.ensureTcToken(routedPeerJid, callbackPeerJid)
		if (!voip || (typeof voip.isInitialized === 'function' && !voip.isInitialized())) {
			return
		}

		if (usableNode.tag === 'offer' && callIdForRouting) {
			// Contexto para reingestar variantes si el motor descarta
			// esta forma sin ReceivedCall (ver buildVoipIncomingVariant).
			this._incomingOfferContexts.set(callIdForRouting, {
				node,
				child: usableNode,
				platform,
				appVersion: String(appVersion ?? ''),
				epochId: String(epochId ?? '0'),
				timestamp: String(timestamp ?? '0'),
				offline,
				routedPeerJid,
				callbackPeerJid,
				creatorJid: String(voipChild.attrs['call-creator'] ?? ''),
				callerPnJid: String(voipChild.attrs.caller_pn ?? ''),
				tcToken,
				at: Date.now()
			})
			this._log('[RTC OFFER PEER]', {
				variant: 1,
				peerServer: jidServerOf(routedPeerJid),
				peerHasDevice: this._hasConcreteDevice(routedPeerJid),
				tcTokenLength: tcToken?.length ?? 0
			})
		}

		switch (usableNode.tag) {
			case 'offer':
				voip.handleSignalingOffer({
					payload: b64,
					peerPlatform: platform || '0',
					peerAppVersion: appVersion,
					epochId,
					timestamp,
					isOffline: offline,
					isOfferNotContact: false,
					peerJid: routedPeerJid,
					tcToken
				})
				break
			case 'ack':
				voip.handleSignalingAck({
					payload: b64,
					ackError: usableNode.attrs.error ?? '0',
					msgType: usableNode.attrs.type ?? '',
					peerJid: routedPeerJid,
					extraData: tcToken
				})
				break
			default:
				voip.handleSignalingMessage({
					payload: b64,
					peerPlatform: platform,
					peerAppVersion: appVersion,
					epochId,
					timestamp,
					isOffline: offline,
					peerJid: routedPeerJid,
					tcToken
				})
				if (callIdForRouting && (usableNode.tag === 'terminate' || usableNode.tag === 'reject')) {
					this._incomingOfferContexts.delete(callIdForRouting)
					this._incomingCallPeerById.delete(callIdForRouting)
					this._remoteDevicePeerByCallId.delete(callIdForRouting)
					this._remoteObfuscatedPeerByCallId.delete(callIdForRouting)
					this._remoteXmppRoutePeerByCallId.delete(callIdForRouting)
				}

				break
		}
	}

	private async _doProcessIncomingReceipt(node: BinaryNode, voip: WasmEngine, activeCallId: string): Promise<void> {
		const baileys = this._requireBaileys()
		const { getAllBinaryNodeChildren, encodeBinaryNode } = baileys
		const receiptChild = getAllBinaryNodeChildren(node)[0]
		if (!receiptChild) {
			return
		}

		const incomingCallId = String(receiptChild.attrs['call-id'] ?? receiptChild.attrs.call_id ?? '')
		const callIdForRouting = incomingCallId || activeCallId
		if (activeCallId && incomingCallId && incomingCallId !== activeCallId) {
			return
		}

		const callbackPeerJid = String(node.attrs.from ?? receiptChild.attrs['call-creator'] ?? '')
		const storedPeerJid = callIdForRouting ? this._incomingCallPeerById.get(callIdForRouting) : undefined
		const routedPeerJid = this._preferOrderedRouteJid(storedPeerJid, callbackPeerJid)
		if (callIdForRouting && routedPeerJid) {
			this._incomingCallPeerById.set(callIdForRouting, routedPeerJid)
		}

		const tcToken = await this.ensureTcToken(routedPeerJid, callbackPeerJid)
		if (!voip || (typeof voip.isInitialized === 'function' && !voip.isInitialized())) {
			return
		}

		voip.handleSignalingReceipt({
			payload: Buffer.from(encodeBinaryNode(node)).toString('base64'),
			peerJid: routedPeerJid,
			tcToken
		})
	}

	private async _maybeDecryptEnc(voipNode: BinaryNode, peerJids: string | string[]): Promise<BinaryNode> {
		const baileys = this._requireBaileys()
		const { getBinaryNodeChild, unpadRandomMax16, proto } = baileys
		const enc = getBinaryNodeChild(voipNode, 'enc')
		if (!enc || !(enc.content instanceof Uint8Array)) {
			return voipNode
		}

		const declaredType = enc.attrs.type
		// Sin tipo Signal conocido solo se acepta tal cual si ya parece
		// la callKey cruda (32 bytes); si viene cifrado con otro tipo,
		// hay que intentar descifrar igual o el motor lo descarta.
		const types =
			declaredType === 'pkmsg' || declaredType === 'msg'
				? [declaredType]
				: enc.content.length > 32
					? ['msg', 'pkmsg']
					: []
		if (!types.length) {
			return voipNode
		}

		const peerList = Array.isArray(peerJids) ? peerJids : [peerJids]
		const candidates = [
			...new Set(
				peerList.flatMap(jid => {
					const clean = String(jid ?? '').trim()
					return clean ? [clean, this._toCallDeviceJid(clean), this._toBareJid(clean)] : []
				})
			)
		].filter(Boolean)
		let lastErr: unknown
		for (const jid of candidates) {
			for (const type of types) {
				try {
					const decrypted: Uint8Array = await this._sock.signalRepository.decryptMessage({
						jid,
						type,
						ciphertext: enc.content
					})
					const parsed: any = proto.Message.decode(unpadRandomMax16(decrypted))
					const callKey = parsed.call?.callKey as Uint8Array | undefined
					if (!callKey || callKey.length === 0) {
						throw new Error('decrypted signaling has no call.callKey')
					}

					enc.content = callKey
					this._log('[RTC ENC DECRYPTED]', { type, candidateServer: jidServerOf(jid), keyLength: callKey.length })
					return voipNode
				} catch (err) {
					lastErr = err
				}
			}
		}

		throw lastErr
	}

	private async _encryptCallKey(
		targetJid: string,
		rawCallKey: Uint8Array,
		count: number
	): Promise<{ encNode: BinaryNode; shouldIncludeDeviceIdentity: boolean }> {
		const baileys = this._requireBaileys()
		const { encodeWAMessage } = baileys
		const primaryDeviceJid = this._toPrimaryDeviceJid(targetJid)
		const sessionTargets =
			primaryDeviceJid && primaryDeviceJid !== targetJid ? [primaryDeviceJid, targetJid] : [targetJid]
		await this._ensureSignalSessions(sessionTargets, false)
		const { type, ciphertext } = await this._sock.signalRepository.encryptMessage({
			jid: targetJid,
			data: encodeWAMessage({ call: { callKey: Buffer.from(rawCallKey) } })
		})
		return {
			encNode: {
				tag: 'enc',
				attrs: { v: '2', type, count: String(count) },
				content: Buffer.from(ciphertext)
			},
			shouldIncludeDeviceIdentity: type === 'pkmsg'
		}
	}

	private async _ensureSignalSessions(jids: string[], refresh: boolean): Promise<void> {
		const targets = [...new Set(jids.filter(Boolean).map(jid => this._toCallDeviceJid(jid)))]
		if (!targets.length) {
			return
		}

		if (typeof this._sock.assertSessions === 'function') {
			try {
				await this._sock.assertSessions(targets, refresh)
				return
			} catch (err: any) {
				this._log('[RTC ASSERT SESSIONS ERROR]', err?.message || err)
			}
		}

		const baileys = this._requireBaileys()
		const { parseAndInjectE2ESessions } = baileys
		const missing: string[] = []
		for (const jid of targets) {
			try {
				const signalId = this._sock.signalRepository.jidToSignalProtocolAddress(jid)
				const cachedAt = this._ensuredSignalSessions.get(signalId)
				if (!refresh && cachedAt && Date.now() - cachedAt < SESSION_CACHE_TTL_MS) {
					continue
				}

				if (!refresh) {
					const validation = await this._sock.signalRepository.validateSession(jid)
					if (validation.exists) {
						this._ensuredSignalSessions.set(signalId, Date.now())
						continue
					}
				}

				missing.push(jid)
			} catch {
				missing.push(jid)
			}
		}

		if (!missing.length) {
			return
		}

		try {
			const sessionNode = await this._sock.query({
				tag: 'iq',
				attrs: {
					xmlns: 'encrypt',
					type: 'get',
					to: S_WHATSAPP_NET,
					id: this._sock.generateMessageTag()
				},
				content: [
					{
						tag: 'key',
						attrs: {},
						content: missing.map(jid => ({
							tag: 'user',
							attrs: { jid }
						}))
					}
				]
			})
			await parseAndInjectE2ESessions(sessionNode, this._sock.signalRepository)
			for (const jid of missing) {
				try {
					this._ensuredSignalSessions.set(this._sock.signalRepository.jidToSignalProtocolAddress(jid), Date.now())
				} catch {}
			}
		} catch (err: any) {
			this._log('[RTC ENSURE SIGNAL SESSION ERROR]', {
				message: err?.message || String(err),
				targets: missing
			})
			if (
				String(err?.message || err)
					.toLowerCase()
					.includes('connection closed') ||
				String(err?.message || err)
					.toLowerCase()
					.includes('socket')
			) {
				return
			}

			throw err
		}
	}

	private _appendDeviceIdentity(voipNode: BinaryNode): void {
		const baileys = this._requireBaileys()
		const { getBinaryNodeChild, encodeSignedDeviceIdentity } = baileys
		if (getBinaryNodeChild(voipNode, 'device-identity')) {
			return
		}

		const account = this._sock.authState.creds.account
		if (!account) {
			return
		}

		const children = getNodeChildren(voipNode)
		children.push({
			tag: 'device-identity',
			attrs: {},
			content: encodeSignedDeviceIdentity(account, true)
		})
		setNodeChildren(voipNode, children)
	}

	private _toBareJid(jid: string): string {
		const { jidDecode, jidEncode } = this._requireBaileys()
		return toVoipBareJid(jid, jidDecode, jidEncode)
	}

	private _toCallDeviceJid(jid: string): string {
		const { jidDecode } = this._requireBaileys()
		return toVoipCallDeviceJid(jid, jidDecode)
	}

	private _toPrimaryDeviceJid(jid: string): string | undefined {
		const { jidDecode } = this._requireBaileys()
		const decoded = jidDecode(jid)
		if (!decoded?.user) {
			return undefined
		}

		const device = decoded.device
		if (device === null || device === undefined || device === 0) {
			return undefined
		}

		const server = resolveJidServer(jid, decoded.server)
		if (NON_USER_SERVERS.has(server)) {
			return undefined
		}

		return `${decoded.user}:0@${server}`
	}

	private _hasConcreteDevice(jid: string): boolean {
		const decoded = this._requireBaileys().jidDecode(jid)
		return !!decoded?.user && decoded.device !== null && decoded.device !== undefined
	}

	private _preferDeviceRouteJid(...candidates: Array<string | undefined>): string {
		for (const candidate of candidates) {
			const jid = String(candidate ?? '').trim()
			if (jid && this._hasConcreteDevice(jid)) {
				return jid
			}
		}

		for (const candidate of candidates) {
			const jid = String(candidate ?? '').trim()
			if (jid) {
				return this._toCallDeviceJid(jid)
			}
		}

		return ''
	}

	private _preferOrderedRouteJid(...candidates: Array<string | undefined>): string {
		for (const candidate of candidates) {
			const jid = String(candidate ?? '').trim()
			if (jid) {
				return this._toCallDeviceJid(jid)
			}
		}

		return ''
	}

	private _pickConcreteRouteHint(...candidates: Array<string | undefined>): string {
		for (const candidate of candidates) {
			const jid = String(candidate ?? '').trim()
			if (jid && this._hasConcreteDevice(jid)) {
				return jid
			}
		}

		return ''
	}

	private _resolveOutboundPeerJid(callId: string, wasmPeerJid: string): string {
		const peerJid = String(wasmPeerJid ?? '').trim()
		if (!peerJid) {
			// Al colgar, el motor emite señalización con peer vacío:
			// sin fallback el stanza salía sin destino y el peer
			// quedaba en «Reconectando…». Usar el dispositivo remoto
			// ya conocido de esta llamada.
			return (callId && this._remoteDevicePeerByCallId.get(callId)) || ''
		}

		if (!callId) {
			return peerJid
		}

		return resolveVoipOutboundPeerJid(
			peerJid,
			this._remoteDevicePeerByCallId.get(callId),
			this._requireBaileys().jidDecode
		)
	}

	private _expandSignalSessionTargets(jids: string[]): string[] {
		return [
			...new Set(
				jids.flatMap(jid => {
					const primary = this._toPrimaryDeviceJid(jid)
					return primary && primary !== jid ? [primary, jid] : [jid]
				})
			)
		]
	}

	private _normalizeStartCallPeerList(peerJid: string, jids: string[]): string[] {
		return sanitizeVoipPeerDeviceList(peerJid, jids, this._requireBaileys().jidDecode)
	}

	private _findTcTokenNodes(node: unknown): BinaryNode[] {
		const result: BinaryNode[] = []
		const walk = (item: unknown): void => {
			if (!item) {
				return
			}

			if (Array.isArray(item)) {
				for (const child of item) {
					walk(child)
				}

				return
			}

			if (typeof item !== 'object') {
				return
			}

			const obj = item as BinaryNode
			if (
				obj.tag === 'token' &&
				(obj.attrs?.type === 'trusted_contact' || obj.attrs?.type === undefined) &&
				obj.content instanceof Uint8Array &&
				obj.content.length > 0
			) {
				result.push(obj)
			}

			if (Array.isArray(obj.content)) {
				for (const child of obj.content) {
					walk(child)
				}
			}
		}

		walk(node)
		return result
	}

	private _processPrivacyTokenNotification(node: BinaryNode): void {
		const baileys = this._requireBaileys()
		const { getAllBinaryNodeChildren, getBinaryNodeChildren } = baileys
		const child = getAllBinaryNodeChildren(node)[0]
		const tokenNodes = child ? getBinaryNodeChildren(child, 'token') : []
		for (const tokenNode of tokenNodes) {
			const jid = String(tokenNode.attrs?.jid || node.attrs?.from || '')
			const content = tokenNode.content
			if (jid && content instanceof Uint8Array && content.length > 0) {
				this._log('[RTC TC TOKEN FROM RAW NOTIFICATION]', {
					length: content.length
				})
				this._storeTcToken(
					jid,
					Buffer.from(content),
					String(tokenNode.attrs?.t ?? Math.floor(Date.now() / 1000))
				).catch(() => {})
			}
		}
	}

	private async _getTcTokenCandidateJids(jid: string): Promise<string[]> {
		const result = new Set<string>()
		const bare = this._toBareJid(jid)
		if (bare) {
			result.add(bare)
		}

		try {
			const lid = await this._sock.signalRepository?.lidMapping?.getLIDForPN?.(bare)
			if (lid) {
				result.add(this._toBareJid(lid))
			}
		} catch {}

		try {
			const pn = await this._sock.signalRepository?.lidMapping?.getPNForLID?.(bare)
			if (pn) {
				result.add(this._toBareJid(pn))
			}
		} catch {}

		return [...result].filter(Boolean)
	}

	private async _storeTcToken(jid: string, token: Uint8Array | Buffer, timestamp = ''): Promise<Buffer> {
		const candidates = await this._getTcTokenCandidateJids(jid)
		if (!candidates.length) {
			candidates.push(this._toBareJid(jid))
		}

		const write: Record<string, { token: Buffer; timestamp: string }> = {}
		for (const storageJid of candidates) {
			if (!storageJid) {
				continue
			}

			write[storageJid] = {
				token: Buffer.from(token),
				timestamp: String(timestamp || Math.floor(Date.now() / 1000))
			}
			this._rememberTcToken(storageJid, token, timestamp)
		}

		try {
			if (Object.keys(write).length) {
				await this._sock.authState.keys.set({ tctoken: write })
			}
		} catch {}

		return Buffer.from(token)
	}

	private async _waitForTcToken(jid: string, timeoutMs = TC_TOKEN_REQUEST_TIMEOUT_MS): Promise<Buffer | undefined> {
		const candidates = await this._getTcTokenCandidateJids(jid)
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				for (const candidate of candidates) {
					const waiters = this._pendingTcTokenWaiters.get(candidate)
					if (!waiters) {
						continue
					}

					this._pendingTcTokenWaiters.set(
						candidate,
						waiters.filter(fn => fn !== done)
					)
				}

				const anyWaiters = this._pendingTcTokenWaiters.get('*')
				if (anyWaiters) {
					this._pendingTcTokenWaiters.set(
						'*',
						anyWaiters.filter(fn => fn !== done)
					)
				}

				resolve(undefined)
			}, timeoutMs)
			const done = (token: Buffer): void => {
				clearTimeout(timer)
				resolve(Buffer.from(token))
			}

			for (const candidate of candidates) {
				const waiters = this._pendingTcTokenWaiters.get(candidate) || []
				waiters.push(done)
				this._pendingTcTokenWaiters.set(candidate, waiters)
			}

			const anyWaiters = this._pendingTcTokenWaiters.get('*') || []
			anyWaiters.push(done)
			this._pendingTcTokenWaiters.set('*', anyWaiters)
		})
	}

	private _rememberTcToken(jid: string, token: Uint8Array | Buffer, timestamp = ''): void {
		const bareJid = this._toBareJid(jid)
		if (!token?.length) {
			return
		}

		this._observedTcTokens.set(bareJid, {
			token: Buffer.from(token),
			timestamp
		})
		const notify = (key: string): void => {
			const waiters = this._pendingTcTokenWaiters.get(key)
			if (waiters?.length) {
				this._pendingTcTokenWaiters.delete(key)
				for (const waiter of waiters) {
					waiter(Buffer.from(token))
				}
			}
		}

		notify(bareJid)
		notify('*')
	}

	private async _getTcToken(jid: string): Promise<Buffer | undefined> {
		const candidates = await this._getTcTokenCandidateJids(jid)
		for (const candidate of candidates) {
			const observed = this._observedTcTokens.get(candidate)?.token
			if (observed?.length) {
				return Buffer.from(observed)
			}
		}

		try {
			const data = await this._sock.authState.keys.get('tctoken', candidates)
			for (const candidate of candidates) {
				const token = data[candidate]?.token
				if (token && token.length > 0) {
					this._rememberTcToken(candidate, token, data[candidate]?.timestamp)
					return Buffer.from(token)
				}
			}
		} catch {}

		return undefined
	}
}

export default SignalingBridge
