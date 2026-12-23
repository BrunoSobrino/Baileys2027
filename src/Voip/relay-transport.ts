/**
 * src/Voip/relay-transport.ts
 *
 * Transporte UDP hacia los servidores relay de WhatsApp (puertos
 * 3478/3480). El motor WASM le entrega paquetes y este los lleva al relay;
 * los paquetes entrantes vuelven al motor por `onTransportMessage`.
 *
 * Transporte primario: manual UDP + DTLS 1.2 + SCTP (`relay-manual.ts`),
 * sin `@roamhq/wrtc` ni ICE: DTLS directo al puerto 3480 (el 3478
 * anunciado se mapea a 3480) verificando la huella del relay. El
 * DataChannel WebRTC (`@roamhq/wrtc`) queda como fallback si el handshake
 * manual falla antes de abrir. Modo configurable con
 * `CALL_RELAY_TRANSPORT`: `auto` (defecto, manual con fallback wrtc),
 * `manual` (sin fallback) o `wrtc` (solo el camino anterior). Timeout del
 * handshake manual: `CALL_RELAY_MANUAL_TIMEOUT_MS` (defecto 10000).
 *
 * Portado a TypeScript desde Elaina (`src/Voip/relay-transport.js`, MIT).
 * El stack VoIP se atribuye en el NOTICE.md de Elaina al proyecto
 * `baileys-caller` de ShellTear, portado a ESM.
 *
 * RIESGOS (heredados del origen, anotados a propósito):
 * - `CALL_DUMP_RELAY_PACKETS_PATH`: si esa variable de entorno está puesta,
 *   CADA paquete de la llamada (audio/vídeo en claro) se vuelca a disco en
 *   ese archivo (JSONL con el contenido en hex). NUNCA activarla en el
 *   panel ni en producción. Por defecto está vacía y no se vuelca nada.
 * - El tráfico UDP va solo hacia los relays de WhatsApp que entrega la
 *   señalización; no hay endpoints de terceros.
 * - `@roamhq/wrtc` es una peer opcional (import dinámico): sin ella no se
 *   puede abrir el DataChannel y las llamadas no llevan media. NO es una
 *   dependencia obligatoria nueva del paquete.
 */

import { appendFileSync } from 'node:fs'
import { ManualRelayConnection } from './relay-manual.js'

const RELAY_PROTO_UDP = 0
const FAUX_WEB_CLIENT_RELAY_PORT = 3478
const TRUE_WEB_CLIENT_RELAY_PORT = 3480
const CONNECTION_TIMEOUT_MS = 20000
const ICE_RESTART_IDLE_THRESHOLD_MS = 10000
const ICE_RTT_POLL_MS = 1000
const MAX_BUFFER_SIZE = 256 * 1024
const MEDIA_DEDUP_WINDOW_MS = 1000

const RELAY_PACKET_LOG_PATH = process.env.CALL_DUMP_RELAY_PACKETS_PATH ?? ''
const DISABLE_IPV6 = process.env.CALL_DISABLE_IPV6 !== '0'
const RELAY_PORT_MODE = process.env.CALL_RELAY_PORT_MODE === 'web' ? 'web' : 'original'
const USE_ORIGINAL_RELAY_PORTS = RELAY_PORT_MODE === 'original'

/**
 * El motor prueba rutas enviando el mismo paquete media por varios
 * relays al conectar; el peer recibía cada copia y reproducía el
 * inicio repetido (x4) hasta elegirse ruta. Un paquete media exacto
 * ya enviado por un relay abierto no se reenvía por otro en ventana
 * corta. STUN queda exento: cada relay necesita su allocate/bind.
 */
export class MediaPacketDeduper {
	private _seen = new Map<string, number>()
	duplicatesDropped = 0

	/** True si debe enviarse (y lo marca); false si es copia reciente. */
	shouldSend(packet: Uint8Array, now = Date.now()): boolean {
		if (packet.byteLength < 2 || ((packet[0] ?? 0) & 0xc0) === 0) {
			return true
		}

		let h1 = 0x811c9dc5
		let h2 = 0x01000193
		for (const byte of packet) {
			h1 = Math.imul(h1 ^ byte, 0x01000193)
			h2 = Math.imul(h2 + byte, 0x85ebca6b) ^ (h2 >>> 13)
		}

		const key = `${packet.byteLength}:${h1 >>> 0}:${h2 >>> 0}`
		const seenAt = this._seen.get(key)
		if (seenAt !== undefined && now - seenAt < MEDIA_DEDUP_WINDOW_MS) {
			this.duplicatesDropped += 1
			return false
		}

		this._seen.set(key, now)
		if (this._seen.size > 4096) {
			for (const [k, at] of this._seen) {
				if (now - at >= MEDIA_DEDUP_WINDOW_MS) this._seen.delete(k)
			}
		}

		return true
	}
}

/** Modo de transporte relay: manual primario, wrtc fallback, o forzado. */
export type RelayTransportMode = 'auto' | 'manual' | 'wrtc'

/** Resuelve el modo desde el valor de entorno/config (defecto `auto`). */
export const resolveRelayTransportMode = (value: string | undefined): RelayTransportMode =>
	value === 'manual' || value === 'wrtc' ? value : 'auto'

const RELAY_TRANSPORT_MODE = resolveRelayTransportMode(process.env.CALL_RELAY_TRANSPORT)
const MANUAL_HANDSHAKE_TIMEOUT_MS = Number(process.env.CALL_RELAY_MANUAL_TIMEOUT_MS) || 10000

/** Puerto UDP directo del transporte manual: 3478 anunciado → 3480. */
export const getManualRelayPort = (port: number): number =>
	port === FAUX_WEB_CLIENT_RELAY_PORT ? TRUE_WEB_CLIENT_RELAY_PORT : port

/** Huella DTLS fija que espera el relay de WhatsApp (ver origen). */
const RELAY_DTLS_FINGERPRINT =
	'F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68'

/** Especificador del peer opcional WebRTC (import dinámico, ver `_loadWrtc`). */
const WRTC_SPECIFIER = '@roamhq/wrtc'

/** Config que recibe el transporte (la pone `VoipClient`). */
export interface RelayTransportConfig {
	onTransportMessage: (data: Uint8Array, ip: string, port: number) => void
	onIceRtt?: (rttMs: number, ip: string, port: number) => void
	/** Logger enmascarado: solo estados y conteos, sin IPs ni tokens. */
	logger?: (...args: any[]) => void
	/** Modo de transporte; por defecto el de `CALL_RELAY_TRANSPORT`/`auto`. */
	transportMode?: RelayTransportMode
	/** Timeout del handshake manual antes de fallback/fallo visible. */
	manualHandshakeTimeoutMs?: number
}

/** Un relay tal como lo describe la lista que entrega el motor. */
export interface RelayInfo {
	id: string
	relayId: number
	ip: string
	port: number
	originalPort: number
	isIPv6: boolean
	token: string
	authToken?: string
	key: string
	name: string
	enableEdgerayDtlsActiveMode: boolean
}

/** Actualización de lista de relays (evento 156 del motor). */
export interface RelayListUpdate {
	relays?: Array<{
		token_id?: number
		relay_id?: number
		relay_name?: string
		auth_token_id?: number
		addresses?: Array<{
			protocol?: number
			ipv4?: string
			ipv6?: string
			port?: number
			port_v6?: number
		}>
	}>
	relay_tokens?: string[]
	auth_tokens?: string[]
	relay_key?: string
	enable_edgeray_dtls_active_mode?: boolean
}

export interface RelayStats {
	sentPackets: number
	receivedPackets: number
	sentBytes: number
	receivedBytes: number
	droppedPackets: number
	openConnections: number
}

type ConnectionState = 'none' | 'connecting' | 'open' | 'closed' | 'failed'

interface RelayConnection {
	info: RelayInfo
	state: ConnectionState
	peerConnection: any
	dataChannel: any
	manual: ManualRelayConnection | null
	activeTransport: 'manual' | 'wrtc' | null
	iceCandidate: string | null
	packetBuffer: ArrayBuffer[]
	bufferedBytes: number
	connectPromise: Promise<void> | null
	connectionTimeout: ReturnType<typeof setTimeout> | null
	iceStatsInterval: ReturnType<typeof setInterval> | null
	lastIceRttMs: number | null
	hasReceivedFirstPacket: boolean
	hasNonStunPacketSent: boolean
	sentMedia: boolean
	lastRxPacketTime: number
	isReconnecting: boolean
	triedAlternatePort: boolean
	iceCandidateTypes: Set<string>
	stats: Omit<RelayStats, 'openConnections'>
}

const getConnectionIdentifier = (ip: string, port: number): string =>
	ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`

const createEmptyStats = (): Omit<RelayStats, 'openConnections'> => ({
	sentPackets: 0,
	receivedPackets: 0,
	sentBytes: 0,
	receivedBytes: 0,
	droppedPackets: 0
})

const getRelayLookupId = (ip: string, port: number): string =>
	getConnectionIdentifier(ip, port === TRUE_WEB_CLIENT_RELAY_PORT ? TRUE_WEB_CLIENT_RELAY_PORT : port)

const getRtcConnectPort = (info: RelayInfo): number =>
	info.ip === '157.240.24.133' ? FAUX_WEB_CLIENT_RELAY_PORT : info.port

/** Puerto relay alternativo: el de la lista (original) y el web se alternan. */
export const getAlternateRelayPort = (port: number): number =>
	port === TRUE_WEB_CLIENT_RELAY_PORT ? FAUX_WEB_CLIENT_RELAY_PORT : TRUE_WEB_CLIENT_RELAY_PORT

const getVoipStackPort = (info: RelayInfo): number => {
	if (USE_ORIGINAL_RELAY_PORTS) {
		return info.originalPort || info.port
	}

	const sourcePort = info.originalPort || info.port
	return sourcePort === TRUE_WEB_CLIENT_RELAY_PORT ? TRUE_WEB_CLIENT_RELAY_PORT : FAUX_WEB_CLIENT_RELAY_PORT
}

const bufferPacket = (connection: RelayConnection, packet: ArrayBuffer): boolean => {
	if (packet.byteLength > MAX_BUFFER_SIZE) {
		connection.stats.droppedPackets += 1
		return false
	}

	while (connection.packetBuffer.length > 0 && connection.bufferedBytes + packet.byteLength > MAX_BUFFER_SIZE) {
		const dropped = connection.packetBuffer.shift()
		if (dropped) {
			connection.bufferedBytes -= dropped.byteLength
			connection.stats.droppedPackets += 1
		}
	}

	connection.packetBuffer.push(packet)
	connection.bufferedBytes += packet.byteLength
	return true
}

const shiftPacket = (connection: RelayConnection): ArrayBuffer | null => {
	const packet = connection.packetBuffer.shift() ?? null
	if (packet) {
		connection.bufferedBytes -= packet.byteLength
	}

	return packet
}

const replaceIceCredentials = (sdp: string, ufrag: string | undefined, pwd: string | undefined): string =>
	sdp.replace(/a=ice-ufrag:[^\r\n]+/g, `a=ice-ufrag:${ufrag}`).replace(/a=ice-pwd:[^\r\n]+/g, `a=ice-pwd:${pwd}`)

const replaceDtlsFingerprint = (sdp: string, algorithm: string, fingerprint: string): string =>
	sdp.replace(/a=fingerprint:[^\r\n]+/g, `a=fingerprint:${algorithm} ${fingerprint}`)

const removeIceCandidates = (sdp: string): string =>
	sdp.replace(/a=candidate:[^\r\n]+\r?\n/g, '').replace(/a=end-of-candidates\r?\n?/g, '')

const appendRelayCandidate = (sdp: string, ip: string, port: number): string => {
	const candidate = `a=candidate:2 1 udp 2122262783 ${ip} ${port} typ host generation 0 network-cost 5`
	return `${removeIceCandidates(sdp)}${candidate}\r\na=end-of-candidates\r\n`
}

/**
 * Ufrag ICE válido para SDP (RFC 8445: 4-256 caracteres ICE). En vivo
 * (2026-12-21) sin auth_token el ufrag salía del relay token y wrtc
 * rechazaba el answer sintetizado («ICE ufrag must be between 4 and 256
 * characters long») en ambos puertos: ese fallback es fútil y no debe
 * reintentarse; solo longitudes en logs, nunca el valor.
 */
export const isValidIceUfrag = (ufrag: string | undefined): boolean =>
	typeof ufrag === 'string' && ufrag.length >= 4 && ufrag.length <= 256 && /^[A-Za-z0-9+/]+$/.test(ufrag)

const buildRemoteRelayAnswer = (offerSdp: string, info: RelayInfo): string => {
	const setupLine = info.enableEdgerayDtlsActiveMode ? 'a=setup:active' : 'a=setup:passive'
	let answerSdp = offerSdp.replace(/a=setup:actpass/g, setupLine)
	answerSdp = replaceIceCredentials(answerSdp, info.authToken ?? info.token, info.key)
	answerSdp = replaceDtlsFingerprint(answerSdp, 'sha-256', RELAY_DTLS_FINGERPRINT)
	answerSdp = answerSdp.replace(/a=ice-options:[^\r\n]+\r\n/g, '')
	answerSdp = answerSdp.replace(/a=max-message-size:[^\r\n]+/g, 'a=max-message-size:1200')
	return appendRelayCandidate(answerSdp, info.ip, info.port)
}

const toArrayBuffer = (data: Uint8Array): ArrayBuffer => {
	const copy = new Uint8Array(data.byteLength)
	copy.set(data)
	return copy.buffer
}

const toUint8Array = (data: unknown): Uint8Array | null => {
	if (data instanceof Uint8Array) {
		return new Uint8Array(data)
	}

	if (Buffer.isBuffer(data)) {
		return new Uint8Array(data)
	}

	if (data instanceof ArrayBuffer) {
		return new Uint8Array(data)
	}

	if (data && typeof data === 'object' && 'byteLength' in data && 'buffer' in data) {
		const view = data as ArrayBufferView
		return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
	}

	return null
}

type RelayPacketKind = 'non_stun' | 'stun_bind' | 'stun_alloc' | 'stun_unknown'

const classifyRelayPacket = (packet: ArrayBuffer): RelayPacketKind => {
	if (packet.byteLength < 2) {
		return 'non_stun'
	}

	const bytes = new Uint8Array(packet)
	const first = bytes[0] ?? 0
	const second = bytes[1] ?? 0
	if ((first & 0xc0) !== 0) {
		return 'non_stun'
	}

	const stunType = ((first & 0x3f) << 8) | second
	if (stunType === 0x0001) {
		return 'stun_bind'
	}

	if (stunType === 0x0003) {
		return 'stun_alloc'
	}

	return 'stun_unknown'
}

/**
 * Vuelca un paquete de llamada a disco SOLO si `CALL_DUMP_RELAY_PACKETS_PATH`
 * está puesta. Ver el aviso de riesgo en la cabecera: no activarla nunca.
 */
const appendRelayPacketLog = (direction: string, connection: RelayConnection, packet: Uint8Array): void => {
	if (!RELAY_PACKET_LOG_PATH) {
		return
	}

	const buffer = Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength)
	appendFileSync(
		RELAY_PACKET_LOG_PATH,
		JSON.stringify({
			ts: new Date().toISOString(),
			direction,
			id: connection.info.id,
			relayId: connection.info.relayId,
			relayName: connection.info.name,
			ip: connection.info.ip,
			rtcPort: connection.info.port,
			voipPort: getVoipStackPort(connection.info),
			size: buffer.byteLength,
			hex: buffer.toString('hex')
		}) + '\n'
	)
}

/**
 * Transporte hacia los relays de WhatsApp por WebRTC. El motor WASM le
 * pasa los paquetes con `send()` y recibe los entrantes por
 * `config.onTransportMessage`.
 */
export class RelayRtcTransport {
	readonly config: RelayTransportConfig

	private _relayInfoById = new Map<string, RelayInfo>()
	private _mediaDeduper = new MediaPacketDeduper()
	private _connections = new Map<string, RelayConnection>()
	private _totals: Omit<RelayStats, 'openConnections'> = createEmptyStats()
	private _wrtcPromise: Promise<any> | null = null

	constructor(config: RelayTransportConfig) {
		this.config = config
	}

	private _log(...args: any[]): void {
		this.config.logger?.(...args)
	}

	private _logState(connection: RelayConnection, extra: Record<string, unknown> = {}): void {
		this._log('[RTC RELAY STATE]', {
			state: connection.state,
			iceState: connection.peerConnection?.iceConnectionState ?? null,
			connectionState: connection.peerConnection?.connectionState ?? null,
			iceGatheringState: connection.peerConnection?.iceGatheringState ?? null,
			dataChannelState: connection.dataChannel?.readyState ?? null,
			transport: connection.activeTransport,
			manualState: connection.manual?.state ?? null,
			relayPort: connection.info.port,
			alternatePortTried: connection.triedAlternatePort,
			localCandidateTypes: [...connection.iceCandidateTypes],
			hasRelayToken: !!connection.info.token,
			relayTokenLength: connection.info.token?.length ?? 0,
			hasAuthToken: !!connection.info.authToken,
			authTokenLength: connection.info.authToken?.length ?? 0,
			iceUfragValid: isValidIceUfrag(connection.info.authToken ?? connection.info.token),
			relayKeyLength: connection.info.key?.length ?? 0,
			edgerayDtlsActive: connection.info.enableEdgerayDtlsActiveMode,
			bufferedPackets: connection.packetBuffer.length,
			sentPackets: connection.stats.sentPackets,
			receivedPackets: connection.stats.receivedPackets,
			droppedPackets: connection.stats.droppedPackets,
			...extra
		})
	}

	updateRelayList(update: RelayListUpdate): void {
		const nextInfoById = new Map<string, RelayInfo>()
		for (const relay of update.relays ?? []) {
			if (
				relay.token_id === null ||
				relay.token_id === undefined ||
				relay.token_id < 0 ||
				relay.token_id >= (update.relay_tokens ?? []).length
			) {
				continue
			}

			const authToken =
				update.auth_tokens &&
				relay.auth_token_id !== null &&
				relay.auth_token_id !== undefined &&
				relay.auth_token_id >= 0
					? update.auth_tokens[relay.auth_token_id]
					: undefined
			for (const address of relay.addresses ?? []) {
				if (address.protocol !== RELAY_PROTO_UDP) {
					continue
				}

				if (address.ipv4 && address.port !== null && address.port !== undefined) {
					const clientPort = USE_ORIGINAL_RELAY_PORTS ? address.port : TRUE_WEB_CLIENT_RELAY_PORT
					const id = getConnectionIdentifier(address.ipv4, clientPort)
					nextInfoById.set(id, {
						id,
						relayId: relay.relay_id ?? 0,
						ip: address.ipv4,
						port: clientPort,
						originalPort: address.port,
						isIPv6: false,
						token: update.relay_tokens?.[relay.token_id] ?? '',
						authToken,
						key: update.relay_key ?? '',
						name: relay.relay_name ?? '',
						enableEdgerayDtlsActiveMode: update.enable_edgeray_dtls_active_mode === true
					})
				}

				if (!DISABLE_IPV6 && address.ipv6 && address.port_v6 !== null && address.port_v6 !== undefined) {
					const clientPort = USE_ORIGINAL_RELAY_PORTS ? address.port_v6 : TRUE_WEB_CLIENT_RELAY_PORT
					const id = getConnectionIdentifier(address.ipv6, clientPort)
					nextInfoById.set(id, {
						id,
						relayId: relay.relay_id ?? 0,
						ip: address.ipv6,
						port: clientPort,
						originalPort: address.port_v6,
						isIPv6: true,
						token: update.relay_tokens?.[relay.token_id] ?? '',
						authToken,
						key: update.relay_key ?? '',
						name: relay.relay_name ?? '',
						enableEdgerayDtlsActiveMode: update.enable_edgeray_dtls_active_mode === true
					})
				}
			}
		}

		for (const id of this._relayInfoById.keys()) {
			if (!nextInfoById.has(id)) {
				this._closeConnection(id)
			}
		}

		this._relayInfoById.clear()
		this._log('[RTC RELAY LIST]', { relays: nextInfoById.size })
		for (const [id, info] of nextInfoById) {
			this._relayInfoById.set(id, info)
			void this._ensureConnection(info)
		}
	}

	send(packet: Uint8Array, ip: string, port: number): number {
		const requestedId = getConnectionIdentifier(ip, port)
		const preferredPort = USE_ORIGINAL_RELAY_PORTS ? port : TRUE_WEB_CLIENT_RELAY_PORT
		const candidateIds = [
			requestedId,
			getConnectionIdentifier(ip, preferredPort),
			getRelayLookupId(ip, TRUE_WEB_CLIENT_RELAY_PORT),
			getRelayLookupId(ip, FAUX_WEB_CLIENT_RELAY_PORT)
		]
		let info: RelayInfo | undefined
		for (const candidateId of candidateIds) {
			info = this._relayInfoById.get(candidateId)
			if (info) {
				break
			}
		}

		if (!info) {
			if (DISABLE_IPV6 && ip.includes(':')) {
				return 0
			}

			const earlyConnection = this._getOrCreateEarlyConnection(ip, port)
			bufferPacket(earlyConnection, toArrayBuffer(packet))
			return packet.byteLength
		}

		const connection = this._getOrCreateConnection(info)
		const arrayBuffer = toArrayBuffer(packet)
		if (
			classifyRelayPacket(arrayBuffer) === 'stun_alloc' &&
			connection.activeTransport === 'wrtc' &&
			connection.state === 'open' &&
			connection.sentMedia &&
			Date.now() - connection.lastRxPacketTime > ICE_RESTART_IDLE_THRESHOLD_MS
		) {
			connection.packetBuffer = []
			connection.bufferedBytes = 0
			bufferPacket(connection, arrayBuffer)
			void this._restartIce(connection)
			return packet.byteLength
		}

		if (this._isOpen(connection)) {
			if (!this._mediaDeduper.shouldSend(packet)) {
				return packet.byteLength
			}

			if (!this._sendBufferedPacket(connection, arrayBuffer)) {
				connection.stats.droppedPackets += 1
			}

			return packet.byteLength
		}

		bufferPacket(connection, arrayBuffer)
		void this._ensureConnection(info)
		return packet.byteLength
	}

	getStats(): RelayStats {
		let openConnections = 0
		for (const connection of this._connections.values()) {
			if (connection.state === 'open') {
				openConnections += 1
			}
		}

		return {
			...this._totals,
			openConnections
		}
	}

	async closeAll(): Promise<void> {
		for (const id of [...this._connections.keys()]) {
			this._closeConnection(id)
		}
	}

	private _newConnection(info: RelayInfo): RelayConnection {
		return {
			info,
			state: 'none',
			peerConnection: null,
			dataChannel: null,
			manual: null,
			activeTransport: null,
			iceCandidate: null,
			packetBuffer: [],
			bufferedBytes: 0,
			connectPromise: null,
			connectionTimeout: null,
			iceStatsInterval: null,
			lastIceRttMs: null,
			hasReceivedFirstPacket: false,
			hasNonStunPacketSent: false,
			sentMedia: false,
			lastRxPacketTime: 0,
			isReconnecting: false,
			triedAlternatePort: false,
			iceCandidateTypes: new Set<string>(),
			stats: createEmptyStats()
		}
	}

	private _getOrCreateConnection(info: RelayInfo): RelayConnection {
		const existing = this._connections.get(info.id)
		if (existing) {
			existing.info = info
			return existing
		}

		const created = this._newConnection(info)
		this._connections.set(info.id, created)
		return created
	}

	private _getOrCreateEarlyConnection(ip: string, port: number): RelayConnection {
		const id = getConnectionIdentifier(ip, port)
		const existing = this._connections.get(id)
		if (existing) {
			return existing
		}

		const placeholderInfo: RelayInfo = {
			id,
			relayId: 0,
			ip,
			port,
			originalPort: port,
			isIPv6: ip.includes(':'),
			token: '',
			key: '',
			name: 'early-packet',
			enableEdgerayDtlsActiveMode: false
		}
		const created = this._newConnection(placeholderInfo)
		this._connections.set(id, created)
		return created
	}

	private async _ensureConnection(info: RelayInfo): Promise<void> {
		const connection = this._getOrCreateConnection(info)
		if (connection.state === 'open' || connection.state === 'connecting') {
			return connection.connectPromise ?? Promise.resolve()
		}

		const promise = this._connect(connection)
		connection.connectPromise = promise
		try {
			await promise
		} catch (err: any) {
			// Sin esto, un fallo al cargar wrtc o al crear la oferta era un
			// rechazo sin registrar y el relay quedaba en silencio.
			connection.state = 'failed'
			this._log('[RTC RELAY CONNECT ERROR]', {
				errorName: err?.name ?? 'Error',
				errorMessage: String(err?.message ?? err).slice(0, 200),
				relayPort: connection.info.port
			})
			this._logState(connection)
			this._retryAlternatePort(connection)
		} finally {
			connection.connectPromise = null
		}
	}

	/**
	 * Si ICE no abre por el puerto de la lista, reintenta una vez por el
	 * puerto web alternativo (3478/3480). En paneles con UDP filtrado o
	 * con el puerto original cerrado, el otro puede responder; si tampoco,
	 * el estado failed con candidatos y conteos queda registrado.
	 */
	private _retryAlternatePort(connection: RelayConnection): void {
		// En modo manual no hay fallback: el puerto alternativo mapea al
		// mismo endpoint manual (3478→3480), reintentar no aporta nada.
		if ((this.config.transportMode ?? RELAY_TRANSPORT_MODE) === 'manual') {
			return
		}

		if (connection.triedAlternatePort || connection.state === 'open') {
			return
		}

		connection.triedAlternatePort = true
		connection.info = { ...connection.info, port: getAlternateRelayPort(connection.info.port) }
		connection.state = 'none'
		this._log('[RTC RELAY ALTERNATE PORT RETRY]', { relayPort: connection.info.port })
		void this._ensureConnection(connection.info)
	}

	private async _connect(connection: RelayConnection): Promise<void> {
		const mode = this.config.transportMode ?? RELAY_TRANSPORT_MODE
		// En el reintento por puerto alternativo el endpoint manual sería el
		// mismo (3478→3480), así que ese reintento va directo a wrtc.
		if (mode !== 'wrtc' && !connection.triedAlternatePort) {
			try {
				await this._connectManual(connection)
				return
			} catch (err: any) {
				// Fallo visible y enmascarado: solo el código, sin endpoint.
				this._log('[RTC RELAY MANUAL CONNECT ERROR]', {
					errorCode: typeof err?.code === 'string' ? err.code : 'manual-connect-failed',
					fallbackToWrtc: mode === 'auto',
					edgerayDtlsActive: connection.info.enableEdgerayDtlsActiveMode
				})
				connection.manual?.close()
				connection.manual = null
				connection.activeTransport = null
				if (mode === 'manual') {
					throw err
				}
			}
		}

		await this._connectWrtc(connection)
	}

	/**
	 * Transporte manual primario: UDP + DTLS 1.2 + SCTP directo al relay.
	 * Rol DTLS servidor si el relay viene en modo activo
	 * (`enableEdgerayDtlsActiveMode`); cliente en caso contrario. La huella
	 * del certificado del relay se verifica contra la constante fija.
	 */
	private async _connectManual(connection: RelayConnection): Promise<void> {
		connection.state = 'connecting'
		let wasOpen = false
		const manual = new ManualRelayConnection({
			host: connection.info.ip,
			port: getManualRelayPort(connection.info.port),
			role: connection.info.enableEdgerayDtlsActiveMode ? 'server' : 'client',
			expectedFingerprint: RELAY_DTLS_FINGERPRINT,
			handshakeTimeoutMs: this.config.manualHandshakeTimeoutMs ?? MANUAL_HANDSHAKE_TIMEOUT_MS,
			onMessage: data => this._handleIncomingPacket(connection, data),
			// STUN crudo entrante: al WASM sin responderlo (lo genera él).
			onStunMessage: data => this._handleIncomingPacket(connection, data),
			onRtt: rttMs => this.config.onIceRtt?.(rttMs, connection.info.ip, connection.info.port),
			onDropped: count => {
				connection.stats.droppedPackets += count
				this._totals.droppedPackets += count
			},
			onStateChange: (state, code) => {
				if (wasOpen && (state === 'failed' || state === 'closed')) {
					connection.state = state === 'failed' ? 'failed' : 'closed'
					this._log('[RTC RELAY MANUAL CLOSED]', { state, code: code ?? null })
					this._logState(connection)
				}
			},
			logger: (...args: unknown[]) => this._log(...args)
		})
		connection.manual = manual
		connection.activeTransport = 'manual'
		await manual.connect()
		wasOpen = true
		connection.state = 'open'
		connection.isReconnecting = false
		this._logState(connection)
		this._flushBufferedPackets(connection)
	}

	private async _connectWrtc(connection: RelayConnection): Promise<void> {
		if (!isValidIceUfrag(connection.info.authToken ?? connection.info.token)) {
			// Sin ufrag ICE válido el answer sintetizado siempre rechaza;
			// fallar visible una vez, sin puerto alternativo ni bucle.
			connection.triedAlternatePort = true
			const error = new Error('relay ICE ufrag invalid for wrtc fallback') as Error & { code?: string }
			error.code = 'ice-ufrag-invalid'
			throw error
		}

		const wrtcModule = await this._loadWrtc()
		const { RTCPeerConnection } = wrtcModule
		if (typeof RTCPeerConnection !== 'function') {
			throw new Error('RTCPeerConnection unavailable from @roamhq/wrtc')
		}

		this._closePeerObjects(connection)
		connection.state = 'connecting'
		const pc = new RTCPeerConnection()
		const dc = pc.createDataChannel('pre-negotiated', {
			negotiated: true,
			id: 0,
			ordered: false,
			maxRetransmits: 0,
			priority: 'high'
		})
		connection.peerConnection = pc
		connection.dataChannel = dc
		dc.binaryType = 'arraybuffer'
		dc.onopen = () => {
			connection.state = 'open'
			connection.activeTransport = 'wrtc'
			connection.isReconnecting = false
			if (connection.connectionTimeout) {
				clearTimeout(connection.connectionTimeout)
				connection.connectionTimeout = null
			}

			this._logState(connection)
			this._flushBufferedPackets(connection)
			this._startIceRttPolling(connection)
		}

		dc.onclose = () => {
			if (connection.state !== 'failed') {
				connection.state = 'closed'
			}
		}

		dc.onerror = (event: any) => {
			connection.state = 'failed'
			this._log('[RTC RELAY DATA CHANNEL ERROR]', {
				errorMessage: String(event?.error?.message ?? event?.message ?? 'unknown').slice(0, 200)
			})
			this._logState(connection)
		}

		dc.onmessage = (event: any) => {
			this._handleIncomingPacket(connection, event.data)
		}

		pc.onicecandidate = (event: any) => {
			if (event.candidate?.candidate) {
				const type = / typ (\w+)/.exec(event.candidate.candidate)?.[1]
				if (type) {
					connection.iceCandidateTypes.add(type)
				}

				if (!connection.iceCandidate) {
					connection.iceCandidate = event.candidate.candidate
				}
			}
		}

		pc.onicecandidateerror = (event: any) => {
			this._log('[RTC RELAY ICE CANDIDATE ERROR]', {
				errorCode: event?.errorCode ?? null,
				errorText: String(event?.errorText ?? '').slice(0, 200)
			})
		}

		pc.oniceconnectionstatechange = () => {
			const iceFailed = pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed'
			if (iceFailed) {
				connection.state = 'failed'
			}

			this._logState(connection)
			if (iceFailed) {
				this._retryAlternatePort(connection)
			}
		}

		connection.connectionTimeout = setTimeout(() => {
			if (connection.state === 'connecting') {
				connection.state = 'failed'
				// Registrar ANTES de cerrar: cerrando primero, el panel
				// recibía iceState/dataChannelState en null sin evidencia.
				this._logState(connection, { connectTimeout: true })
				this._closePeerObjects(connection)
				this._retryAlternatePort(connection)
			}
		}, CONNECTION_TIMEOUT_MS)
		const offer = await pc.createOffer()
		await pc.setLocalDescription(offer)
		const remoteSdp = buildRemoteRelayAnswer(offer.sdp ?? '', {
			...connection.info,
			port: getRtcConnectPort(connection.info)
		})
		await pc.setRemoteDescription({
			type: 'answer',
			sdp: remoteSdp
		})
	}

	private async _restartIce(connection: RelayConnection): Promise<void> {
		if (connection.isReconnecting || !connection.hasNonStunPacketSent) {
			return
		}

		const { RTCPeerConnection } = await this._loadWrtc()
		if (typeof RTCPeerConnection !== 'function') {
			return
		}

		connection.isReconnecting = true
		try {
			this._closePeerObjects(connection)
			connection.state = 'connecting'
			const pc = new RTCPeerConnection()
			const dc = pc.createDataChannel('pre-negotiated', {
				negotiated: true,
				id: 0,
				ordered: false,
				maxRetransmits: 0,
				priority: 'high'
			})
			connection.peerConnection = pc
			connection.dataChannel = dc
			dc.binaryType = 'arraybuffer'
			dc.onopen = () => {
				connection.state = 'open'
				connection.activeTransport = 'wrtc'
				connection.isReconnecting = false
				this._logState(connection)
				this._flushBufferedPackets(connection)
				this._startIceRttPolling(connection)
			}

			dc.onclose = () => {
				if (connection.state !== 'failed') {
					connection.state = 'closed'
				}
			}

			dc.onerror = (event: any) => {
				connection.state = 'failed'
				this._log('[RTC RELAY DATA CHANNEL ERROR]', {
					errorMessage: String(event?.error?.message ?? event?.message ?? 'unknown').slice(0, 200),
					iceRestart: true
				})
				this._logState(connection, { iceRestart: true })
			}

			dc.onmessage = (event: any) => {
				this._handleIncomingPacket(connection, event.data)
			}

			pc.onicecandidate = (event: any) => {
				if (event.candidate?.candidate) {
					const type = / typ (\w+)/.exec(event.candidate.candidate)?.[1]
					if (type) {
						connection.iceCandidateTypes.add(type)
					}

					if (!connection.iceCandidate) {
						connection.iceCandidate = event.candidate.candidate
					}
				}
			}

			pc.onicecandidateerror = (event: any) => {
				this._log('[RTC RELAY ICE CANDIDATE ERROR]', {
					errorCode: event?.errorCode ?? null,
					errorText: String(event?.errorText ?? '').slice(0, 200),
					iceRestart: true
				})
			}

			pc.oniceconnectionstatechange = () => {
				if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
					connection.state = 'failed'
				}

				this._logState(connection, { iceRestart: true })
			}

			const offer = await pc.createOffer({
				iceRestart: false
			})
			let localSdp = offer.sdp ?? ''
			if (connection.iceCandidate) {
				localSdp = `${removeIceCandidates(localSdp)}a=${connection.iceCandidate}\r\na=end-of-candidates\r\n`
			}

			await pc.setLocalDescription({
				type: 'offer',
				sdp: localSdp
			})
			const remoteSdp = buildRemoteRelayAnswer(localSdp, {
				...connection.info,
				port: getRtcConnectPort(connection.info)
			})
			await pc.setRemoteDescription({
				type: 'answer',
				sdp: remoteSdp
			})
		} catch {
			connection.state = 'failed'
		} finally {
			connection.isReconnecting = false
		}
	}

	private _handleIncomingPacket(connection: RelayConnection, raw: unknown): void {
		const packet = toUint8Array(raw)
		if (!packet) {
			return
		}

		if (!connection.hasReceivedFirstPacket) {
			this._logState(connection, { firstPacket: true, packetBytes: packet.byteLength })
		}

		connection.stats.receivedPackets += 1
		connection.stats.receivedBytes += packet.byteLength
		connection.hasReceivedFirstPacket = true
		connection.lastRxPacketTime = Date.now()
		this._totals.receivedPackets += 1
		this._totals.receivedBytes += packet.byteLength
		appendRelayPacketLog('recv', connection, packet)
		this.config.onTransportMessage(packet, connection.info.ip, getVoipStackPort(connection.info))
	}

	private _flushBufferedPackets(connection: RelayConnection): void {
		while (this._isOpen(connection) && connection.packetBuffer.length > 0) {
			const packet = shiftPacket(connection)
			if (!packet) {
				break
			}

			if (!this._sendBufferedPacket(connection, packet)) {
				connection.stats.droppedPackets += 1
				break
			}
		}
	}

	private _isOpen(connection: RelayConnection): boolean {
		if (connection.state !== 'open') {
			return false
		}

		return connection.activeTransport === 'manual'
			? connection.manual?.state === 'open'
			: connection.dataChannel?.readyState === 'open'
	}

	private _sendBufferedPacket(connection: RelayConnection, packet: ArrayBuffer): boolean {
		try {
			if (connection.activeTransport === 'manual') {
				if (!connection.manual?.send(new Uint8Array(packet))) {
					return false
				}
			} else {
				connection.dataChannel?.send(packet)
			}

			if (classifyRelayPacket(packet) === 'non_stun') {
				connection.hasNonStunPacketSent = true
				connection.sentMedia = true
			}

			connection.stats.sentPackets += 1
			connection.stats.sentBytes += packet.byteLength
			this._totals.sentPackets += 1
			this._totals.sentBytes += packet.byteLength
			appendRelayPacketLog('send', connection, new Uint8Array(packet))
			return true
		} catch {
			return false
		}
	}

	private _startIceRttPolling(connection: RelayConnection): void {
		this._stopIceRttPolling(connection)
		const pc = connection.peerConnection
		if (!pc || typeof pc.getStats !== 'function' || !this.config.onIceRtt) {
			return
		}

		const poll = async (): Promise<void> => {
			const rttMs = await this._readCurrentRoundTripTimeMs(pc)
			if (rttMs === null || rttMs === undefined || connection.lastIceRttMs === rttMs) {
				return
			}

			connection.lastIceRttMs = rttMs
			this.config.onIceRtt?.(rttMs, connection.info.ip, connection.info.port)
		}

		void poll()
		connection.iceStatsInterval = setInterval(() => {
			void poll()
		}, ICE_RTT_POLL_MS)
		connection.iceStatsInterval.unref?.()
	}

	private _stopIceRttPolling(connection: RelayConnection): void {
		if (connection.iceStatsInterval) {
			clearInterval(connection.iceStatsInterval)
			connection.iceStatsInterval = null
		}

		connection.lastIceRttMs = null
	}

	private async _readCurrentRoundTripTimeMs(pc: any): Promise<number | null> {
		try {
			const stats = await pc.getStats()
			const reports: any[] =
				stats && typeof stats.values === 'function'
					? Array.from(stats.values())
					: Array.isArray(stats)
						? stats
						: Object.values(stats ?? {})
			if (!reports.length) {
				return null
			}

			let selectedCandidatePairId = ''
			for (const report of reports) {
				if (report?.type === 'transport' && typeof report.selectedCandidatePairId === 'string') {
					selectedCandidatePairId = report.selectedCandidatePairId
					break
				}
			}

			const candidatePairs = reports.filter(report => report?.type === 'candidate-pair')
			const selectedPair =
				(selectedCandidatePairId && candidatePairs.find(report => report?.id === selectedCandidatePairId)) ||
				candidatePairs.find(report => report?.selected || report?.nominated) ||
				candidatePairs[0]
			const rttSeconds =
				typeof selectedPair?.currentRoundTripTime === 'number'
					? selectedPair.currentRoundTripTime
					: typeof selectedPair?.totalRoundTripTime === 'number' &&
						  typeof selectedPair?.responsesReceived === 'number' &&
						  selectedPair.responsesReceived > 0
						? selectedPair.totalRoundTripTime / selectedPair.responsesReceived
						: null
			if (rttSeconds === null || rttSeconds === undefined || !Number.isFinite(rttSeconds) || rttSeconds <= 0) {
				return null
			}

			return Math.max(1, Math.round(rttSeconds * 1000))
		} catch {
			return null
		}
	}

	private _closeConnection(id: string): void {
		const connection = this._connections.get(id)
		if (!connection) {
			return
		}

		if (connection.connectionTimeout) {
			clearTimeout(connection.connectionTimeout)
			connection.connectionTimeout = null
		}

		this._closePeerObjects(connection)
		connection.state = 'closed'
		connection.packetBuffer = []
		connection.bufferedBytes = 0
		this._connections.delete(id)
	}

	private _closePeerObjects(connection: RelayConnection): void {
		this._stopIceRttPolling(connection)
		try {
			connection.manual?.close()
		} catch {}

		connection.manual = null
		if (connection.activeTransport === 'manual') {
			connection.activeTransport = null
		}

		try {
			connection.dataChannel?.close?.()
		} catch {}

		try {
			connection.peerConnection?.close?.()
		} catch {}

		connection.dataChannel = null
		connection.peerConnection = null
	}

	/**
	 * Carga `@roamhq/wrtc` solo cuando hace falta (peer opcional). El
	 * especificador va en una variable para que el import dinámico no se
	 * resuelva en tiempo de compilación: sin el paquete instalado, el
	 * import rechaza y la llamada no puede llevar media, pero el resto del
	 * módulo sigue cargando.
	 */
	private _loadWrtc(): Promise<any> {
		this._wrtcPromise ??= import(WRTC_SPECIFIER).then(module => module.default ?? module)
		return this._wrtcPromise
	}
}

export default RelayRtcTransport
