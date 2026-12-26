/**
 * src/Voip/index.ts
 *
 * Cliente VoIP: llamadas de voz/vídeo y de grupo de WhatsApp desde el bot
 * (`call`, `callGroup`, `joinGroupCall`, `acceptCall`), reproducción de
 * audio/vídeo/playlists en la llamada y compartir pantalla.
 *
 * Portado a TypeScript desde Elaina (`src/Voip/index.js`, MIT).
 * El stack VoIP se atribuye en el NOTICE.md de Elaina al proyecto
 * `baileys-caller` de ShellTear, portado a ESM.
 *
 * Notas de integración:
 * - Requiere los assets `src/assets/wasm/` (`whatsapp.wasm`, `loader.js`,
 *   `worker-modules.js`) y `ffmpeg` para audio/vídeo. Sin el WASM,
 *   `connect()` rechaza; sin ffmpeg, las llamadas no llevan media.
 * - El socket se tipa como `any` (precedente de `builders.ts`).
 * - Los textos de error en indonesio se conservan tal cual del origen.
 * - `makeVoipClient` es el atajo: crea el cliente y conecta.
 *
 * RIESGOS (heredados del origen, anotados a propósito): ver
 * `wasm-engine.ts` (WASM sin auditar, `vm`) y `relay-transport.ts`
 * (`CALL_DUMP_RELAY_PACKETS_PATH` no se activa nunca).
 */

import { createHmac, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { jidDecode } from '../WABinary/jid-utils.js'
import { AudioFeeder } from './audio-feeder.js'
import { RelayRtcTransport } from './relay-transport.js'
import type { VoipOfferAck } from './signaling.js'
import { sanitizeVoipPeerDeviceList, SignalingBridge, VOIP_INCOMING_OFFER_VARIANTS } from './signaling.js'
import type { CallStateValue } from './types.js'
import { CallState } from './types.js'
import { VIDEO_FORMAT_I420, VideoFeeder } from './video-feeder.js'
import type { CaptureConfig, VideoCaptureConfig } from './wasm-engine.js'
import { WasmEngine } from './wasm-engine.js'

export { CallState }
export type { CallStateValue }
export { VideoFeeder, VIDEO_FORMAT_I420 } from './video-feeder.js'
export { AudioFeeder } from './audio-feeder.js'
// Extra frente al `index.js` de Elaina (que no los re-exporta): las piezas
// internas del bloque, útiles para pruebas e integración.
export {
	buildVoipIncomingStanza,
	buildVoipIncomingVariant,
	SignalingBridge,
	VOIP_INCOMING_OFFER_VARIANTS
} from './signaling.js'
export type { VoipIncomingOfferVariant, VoipOfferAck } from './signaling.js'
export { WasmEngine, normalizePeerPlatform } from './wasm-engine.js'
export { RelayRtcTransport } from './relay-transport.js'
export type { CaptureConfig, VideoCaptureConfig } from './wasm-engine.js'
export type { RelayListUpdate, RelayStats, RelayTransportConfig, RelayTransportMode } from './relay-transport.js'
export type { FeederHooks } from './audio-feeder.js'

// TODO: tipar con WASocket — el cliente/socket se tipa como `any` para que
// compile mientras se integra con el tipo WASocket del repo.
type SocketClient = any

const SHA256_LEN = 32

const toBareJid = (jid?: string | null): string | undefined => {
	if (!jid) {
		return jid ?? undefined
	}

	const value = String(jid)
	const at = value.indexOf('@')
	if (at < 0) {
		return value
	}

	const user = value.slice(0, at).split(':')[0]
	return `${user}@${value.slice(at + 1)}`
}

/** Miembro de grupo ya resuelto para `callGroup`: LID obligatorio, PN opcional. */
export interface GroupCallResolvedMember {
	pn?: string
	lid: string
	devices?: string[]
}

/**
 * Construye los tres arreglos paralelos que recibe `startVoipGroupCall`.
 * Deben ir alineados por índice: un miembro sin PN resuelto deja '' en su
 * posición en vez de acortar `pnUserJids`, y el CSV de dispositivos siempre
 * existe (fallback al dispositivo 0 del LID). Arreglos desalineados hacían
 * que el motor rechazara la llamada de grupo con status -1.
 */
export const buildGroupCallParticipantArrays = (
	members: GroupCallResolvedMember[]
): { pnUserJids: string[]; lidUserJids: string[]; deviceJidsCsv: string[] } => ({
	pnUserJids: members.map(member => member.pn ?? ''),
	lidUserJids: members.map(member => member.lid),
	deviceJidsCsv: members.map(member => {
		const devices = (member.devices ?? []).filter(Boolean)
		if (devices.length) {
			return devices.join(',')
		}

		const decoded = jidDecode(member.lid)
		// jidEncode omite el dispositivo 0; el motor espera el sufijo explícito.
		return decoded ? `${decoded.user}:0@${decoded.server}` : member.lid
	})
})

/**
 * Espera máxima del TC token al llamar. `ensureTcToken` revisa primero la
 * caché: un peer conocido devuelve al instante y esta espera no se nota.
 * Solo un peer nuevo sin token espera, y 1,5 s no alcanzaba para que el
 * token llegara: la llamada arrancaba vacía y el motor la rechazaba antes
 * del offer (status 70008). 8 s cubre la ida y vuelta del IQ de privacidad.
 */
export const VOIP_TC_TOKEN_WAIT_MS = 8000

export const waitForVoipTcToken = async (
	ensure: Promise<Buffer | null | undefined>,
	timeoutMs: number = VOIP_TC_TOKEN_WAIT_MS
): Promise<Buffer | null> => {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			ensure.then(token => (token?.length ? token : null)),
			new Promise<null>(resolve => {
				timer = setTimeout(() => resolve(null), timeoutMs)
			})
		])
	} finally {
		if (timer) {
			clearTimeout(timer)
		}
	}
}

export interface VoipStartCallError extends Error {
	status: number
	hasTcToken: boolean
	deviceCount: number
}

/**
 * Error claro y enmascarado cuando el motor rechaza `startVoipCall` de forma
 * síncrona (antes del offer, sin timbre). Sin números, JIDs ni tokens: solo
 * status, si había TC token y cuántos dispositivos iban en la lista.
 */
export const buildVoipStartCallError = (
	status: number,
	opts: { hasTcToken: boolean; deviceCount: number; tcTokenWaitMs?: number }
): VoipStartCallError => {
	const waitSeconds = Math.round((opts.tcTokenWaitMs ?? VOIP_TC_TOKEN_WAIT_MS) / 1000)
	const cause =
		status === 70008 && !opts.hasTcToken
			? `causa probable: peer nuevo sin TC token (se esperó ${waitSeconds} s y no llegó); ` +
				'manda primero un mensaje a ese contacto y reintenta la llamada'
			: status === 70008
				? 'causa probable: lista de dispositivos/LID del peer no aceptada o una llamada ' +
					'anterior aún viva en el motor; cuelga la anterior y reintenta'
				: 'el motor rechazó el arranque de la llamada'
	const err = new Error(
		`startCall rechazado antes del offer (status ${status}, dispositivos=${opts.deviceCount}, ` +
			`conTcToken=${opts.hasTcToken ? 'sí' : 'no'}): ${cause}`
	) as VoipStartCallError
	err.status = status
	err.hasTcToken = opts.hasTcToken
	err.deviceCount = opts.deviceCount
	return err
}

/**
 * El motor emite Idle (0) como estado inicial antes de Calling. Tratar ese
 * primer Idle como fin mataba la llamada localmente (feeder sin arrancar,
 * teléfono en «Conectando») aunque el motor siguiera con ella. Idle solo
 * termina si antes hubo un estado no-Idle.
 */
export const shouldForceEndOnCallState = (state: number, seenNonIdleState: boolean): boolean =>
	state === CallState.ActiveElsewhere || state === CallState.Ending || (state === CallState.Idle && seenNonIdleState)

const jidServerOf = (jid: string): string => {
	const at = String(jid ?? '').lastIndexOf('@')
	return at >= 0 ? String(jid).slice(at + 1) : ''
}

const computeHkdf = (key: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array => {
	const effectiveSalt = salt && salt.length > 0 ? Buffer.from(salt) : Buffer.alloc(SHA256_LEN, 0)
	const prk = createHmac('sha256', effectiveSalt).update(key).digest()
	const blocks = Math.ceil(length / SHA256_LEN)
	const okm = Buffer.alloc(blocks * SHA256_LEN)
	let prev: Buffer = Buffer.alloc(0)
	for (let i = 1; i <= blocks; i += 1) {
		prev = createHmac('sha256', prk)
			.update(prev)
			.update(info)
			.update(Buffer.from([i]))
			.digest()
		prev.copy(okm, (i - 1) * SHA256_LEN)
	}

	return new Uint8Array(okm.buffer, okm.byteOffset, length)
}

const computeHmacSha256 = (data: Uint8Array, key: Uint8Array): Uint8Array => {
	const result = createHmac('sha256', Buffer.from(key)).update(data).digest()
	return new Uint8Array(result.buffer, result.byteOffset, result.byteLength)
}

const isCallReceiptNode = (node: any): boolean => {
	if (node?.tag !== 'receipt') {
		return false
	}

	const child = Array.isArray(node.content) ? node.content[0] : null
	return !!(child?.attrs?.['call-id'] || child?.attrs?.call_id)
}

/** Opciones del cliente VoIP. */
export interface VoipClientOptions {
	socket?: SocketClient
	sock?: SocketClient
	conn?: SocketClient
	logger?: (...args: any[]) => void
	debug?: boolean
	wasmPath?: string
	wasmBinary?: Uint8Array | Buffer
	resourcesPath?: string
	storageDir?: string
	ffmpegPath?: string
	/** Recibir audio entrante (evento `audio`). Sin oyente, false ahorra el loop de playback del WASM. */
	receiveAudio?: boolean
	/**
	 * Autoresponder: decide qué hacer con cada offer entrante 1:1.
	 * Sin handler (defecto) el offer se procesa como antes y nadie
	 * contesta desde este cliente. Ver `setIncomingCallHandler`.
	 */
	onIncomingCall?: VoipIncomingCallHandler
	/** Interno: el router del pool despacha los nodos, no este cliente. */
	pooled?: boolean
	pthreadPoolSize?: number
	/** Ms esperando ReceivedCall antes de dar el offer por no ingerido. Defecto 5000. */
	incomingReadyTimeoutMs?: number
}

/** Opciones de una llamada (individual o de grupo). */
export interface VoipCallOptions {
	durationMs?: number
	audioSource?: string
	playlist?: string[]
	endWhenQueueEmpty?: boolean
	idleGraceMs?: number
	audioStartDelayMs?: number
	/** Alias de `audioStartDelayMs` que acepta el origen. */
	audioDelayMs?: number
	video?: boolean
	isVideo?: boolean
	videoSource?: string
	videoPlaylist?: string[]
	screenShare?: boolean
	/** Al unirse a una llamada de grupo, aceptar al entrar (defecto true). */
	joinAndAccept?: boolean
}

export interface VoipGroupCallOptions extends VoipCallOptions {
	participants?: string[]
	metadata?: any
	/**
	 * Chat de voz del grupo en vez de llamada grupal: abre el modo ligero
	 * (`isLightWeight` del motor) y la gente entra sin que le timbre.
	 */
	voiceChat?: boolean
	/** Tipo de entrada al lobby que entiende el motor; defecto 0. */
	lobbyEntryType?: number
	/**
	 * Solo chat de voz: ms máximos esperando ack limpio del offer y
	 * estado Active antes de dar el lobby por no abierto, limpiar y
	 * desconectar. Defecto `VOIP_VOICE_CHAT_CONFIRM_TIMEOUT_MS`.
	 */
	confirmTimeoutMs?: number
}

/** Modo de arranque de `callGroup` tal como lo recibe el motor. */
export const resolveGroupCallMode = (
	opts: Pick<VoipGroupCallOptions, 'voiceChat' | 'lobbyEntryType'>
): { isLightWeight: boolean; lobbyEntryType: number } => ({
	isLightWeight: !!opts.voiceChat,
	lobbyEntryType: Number(opts.lobbyEntryType ?? 0) || 0
})

/**
 * Espera máxima de confirmación del chat de voz. `startGroupCall`
 * devuelve 0 en cuanto el motor acepta el arranque, antes de que el
 * servidor responda el offer: sin esta espera, un ack 412 se anunciaba
 * como «chat de voz abierto» sin lobby, y el cliente quedaba vivo
 * procesando señalización ajena. 20 s cubre offer + ack + Active.
 */
export const VOIP_VOICE_CHAT_CONFIRM_TIMEOUT_MS = 20000

export interface VoipVoiceChatError extends Error {
	/** Código de error del ack del offer ('412', ...), si lo hubo. */
	ackError: string | null
	/** True si no hubo Active dentro del timeout (watchdog). */
	timedOut: boolean
	/** El lobby nunca se confirmó: no anunciar éxito. */
	confirmed: false
}

export const buildVoipVoiceChatError = (opts: {
	ackError?: string | null
	timedOut?: boolean
	ended?: boolean
	timeoutMs?: number
}): VoipVoiceChatError => {
	const ackError = opts.ackError ?? null
	const timedOut = !!opts.timedOut
	const seconds = Math.round((opts.timeoutMs ?? VOIP_VOICE_CHAT_CONFIRM_TIMEOUT_MS) / 1000)
	const cause = ackError
		? `el servidor rechazó el offer del chat de voz (ack ${ackError}); no se abrió ningún lobby`
		: opts.ended
			? 'la llamada terminó antes de que el chat de voz se confirmara; no se abrió ningún lobby'
			: `sin estado Active en ${seconds} s; el lobby no se confirmó y se cerró el cliente VoIP`
	const err = new Error(`chat de voz no confirmado: ${cause}`) as VoipVoiceChatError
	err.ackError = ackError
	err.timedOut = timedOut
	err.confirmed = false
	return err
}

/**
 * Confirmación real del chat de voz: ack del offer sin error Y estado
 * Active del motor. Un ack limpio solo no basta (el lobby puede no
 * existir) y Active sin ack tampoco (puede ser de otra llamada).
 * Rechaza con `VoipVoiceChatError` si el ack trae error, si la
 * llamada termina antes o si vence el watchdog sin Active.
 */
export const waitForVoipVoiceChatConfirmation = (
	call: Pick<ActiveCall, 'state' | 'once' | 'off'>,
	ackPromise: Promise<VoipOfferAck>,
	timeoutMs: number = VOIP_VOICE_CHAT_CONFIRM_TIMEOUT_MS
): Promise<void> =>
	new Promise<void>((resolve, reject) => {
		let ackOk = false
		let active = call.state === CallState.Active
		let settled = false
		const cleanup = (): void => {
			clearTimeout(timer)
			call.off('connected', onConnected)
			call.off('ended', onEnded)
		}

		const finish = (err?: VoipVoiceChatError): void => {
			if (settled) {
				return
			}

			settled = true
			cleanup()
			if (err) {
				reject(err)
			} else {
				resolve()
			}
		}

		const maybeDone = (): void => {
			if (ackOk && active) {
				finish()
			}
		}

		const onConnected = (): void => {
			active = true
			maybeDone()
		}

		const onEnded = (): void => finish(buildVoipVoiceChatError({ ended: true, timeoutMs }))
		const timer = setTimeout(() => finish(buildVoipVoiceChatError({ timedOut: true, timeoutMs })), timeoutMs)
		if (typeof timer.unref === 'function') {
			timer.unref()
		}

		call.once('connected', onConnected)
		call.once('ended', onEnded)
		ackPromise.then(
			ack => {
				if (ack.error && ack.error !== '0') {
					finish(buildVoipVoiceChatError({ ackError: ack.error, timeoutMs }))
					return
				}

				if (ack.timedOut) {
					// Sin ack no hay confirmación posible: que decida
					// el watchdog con su mensaje, salvo Active ya visto.
					if (active) {
						finish(buildVoipVoiceChatError({ timedOut: true, timeoutMs }))
					}

					return
				}

				ackOk = true
				maybeDone()
			},
			() => {}
		)
		maybeDone()
	})

/** Invitación a una llamada de grupo en curso (tal como llega por XMPP). */
export interface VoipCallInvite {
	callId: string
	callCreatorJid: string
	groupJid?: string
	initialPeerJid?: string
	pnUserJids?: string[]
	lidUserJids?: string[]
	deviceJidsCsv?: string[]
	chatName?: string
	/** Aliases que acepta el origen para `callId` / `groupJid` / `callCreatorJid`. */
	id?: string
	from?: string
	creator?: string
}

/** Offer entrante detectado, antes de decidir contestar o no. */
export interface VoipIncomingCall {
	callId: string
	/** JID del peer tal como llegó en el stanza (puede traer dispositivo). */
	peerJid: string
	isVideo: boolean
	groupJid?: string
}

/**
 * Decisión del autoresponder para un offer entrante:
 * - `accept`: contesta y reproduce `playlist`/`audioSource` (TTS o
 *   música); el PCM entrante llega por el evento `audio` de la
 *   llamada si el cliente se creó con `receiveAudio: true`.
 * - `reject`: procesa el offer y cuelga (terminate) sin contestar.
 * - `ignore`: no procesa el offer; sigue timbrando en otros
 *   dispositivos y su señalización posterior se descarta.
 */
export type VoipIncomingDecision =
	| 'accept'
	| 'reject'
	| 'ignore'
	| ({
			action: 'accept' | 'reject' | 'ignore'
			isMicEnabled?: boolean
			/** Se llama con la llamada ya aceptada (grabar `audio`, etc.). */
			onAccepted?: (call: ActiveCall) => void
	  } & VoipCallOptions)

export type VoipIncomingCallHandler = (
	incoming: VoipIncomingCall
) => VoipIncomingDecision | Promise<VoipIncomingDecision>

/** Normaliza la decisión del handler; cualquier otra cosa es `ignore`. */
export const normalizeVoipIncomingDecision = (
	decision: VoipIncomingDecision | null | undefined
): {
	action: 'accept' | 'reject' | 'ignore'
	opts: VoipCallOptions
	isMicEnabled: boolean
	onAccepted?: (call: ActiveCall) => void
} => {
	if (decision === 'accept' || decision === 'reject' || decision === 'ignore') {
		return { action: decision, opts: {}, isMicEnabled: true }
	}

	if (decision && (decision.action === 'accept' || decision.action === 'reject' || decision.action === 'ignore')) {
		const { action, isMicEnabled, onAccepted, ...opts } = decision
		return { action, opts, isMicEnabled: isMicEnabled !== false, onAccepted }
	}

	return { action: 'ignore', opts: {}, isMicEnabled: true }
}

/**
 * Extrae el offer entrante de un nodo `CB:call`, o null si el nodo
 * no es un offer (transport, terminate, ack...). Solo lectura de
 * attrs: no descifra ni toca el contenido.
 */
export const parseVoipIncomingOffer = (node: any): VoipIncomingCall | null => {
	const children = Array.isArray(node?.content) ? node.content : []
	const offer = children.find((child: any) => child?.tag === 'offer')
	if (!offer) {
		return null
	}

	const callId = String(offer.attrs?.['call-id'] ?? offer.attrs?.call_id ?? '')
	const peerJid = String(
		offer.attrs?.participant ?? node?.attrs?.participant ?? node?.attrs?.from ?? offer.attrs?.['call-creator'] ?? ''
	)
	if (!callId || !peerJid) {
		return null
	}

	const offerChildren = Array.isArray(offer.content) ? offer.content : []
	const isVideo = offerChildren.some((child: any) => child?.tag === 'video')
	const groupJid = String(offer.attrs?.['group-jid'] ?? '')
	return { callId, peerJid, isVideo, ...(groupJid ? { groupJid } : {}) }
}

/**
 * Una llamada activa: estado, mute, reproducción de audio/vídeo y fin.
 * Emite `ringing`, `connected`, `ended`, `track`, `trackend`, `idle`,
 * `videotrack`, `videotrackend` y `audio` (PCM entrante).
 */
export class ActiveCall extends EventEmitter {
	readonly callId: string
	readonly engine: WasmEngine
	groupJid?: string
	/** Peer de una llamada entrante aceptada por el autoresponder. */
	peerJid?: string
	/** True si la llamada entró (offer ajeno) en vez de salir de aquí. */
	incoming = false

	_state: CallStateValue = CallState.Idle
	_seenNonIdleState = false
	_endResolver: (reason: string) => void = () => {}
	_endPromise: Promise<string>
	_endTimer: ReturnType<typeof setTimeout> | null = null
	_ended = false
	_ending = false
	_endingGraceTimer: ReturnType<typeof setTimeout> | null = null
	_terminateWaiter: (() => Promise<unknown>) | null = null
	_debugLog: (...args: any[]) => void = () => {}
	_audioSource = 'silence'
	_audioStartDelayMs = 0
	_playlist: string[] = []
	_feeder: AudioFeeder | null = null
	_idleTimer: ReturnType<typeof setTimeout> | null = null
	_endWhenQueueEmpty = true
	_idleGraceMs = 0
	_video = false
	_videoSource = 'black'
	_videoPlaylist: string[] = []
	_videoFeeder: VideoFeeder | null = null
	_screenShare = false

	constructor(callId: string, engine: WasmEngine, durationMs?: number) {
		super()
		this.callId = callId
		this.engine = engine
		this._endPromise = new Promise<string>(resolve => {
			this._endResolver = resolve
		})
		if (durationMs !== undefined && durationMs > 0) {
			this._endTimer = setTimeout(() => {
				this._debugLog('[RTC CALL DURATION TIMER]', { durationMs, state: this._state })
				this.end()
			}, durationMs)
		}
	}

	get state(): CallStateValue {
		return this._state
	}

	/** Fija/reinicia el tope de duración (llamada entrante ya creada). */
	_setDuration(durationMs?: number): void {
		if (this._endTimer) {
			clearTimeout(this._endTimer)
			this._endTimer = null
		}

		if (durationMs !== undefined && durationMs > 0 && !this._ended) {
			this._endTimer = setTimeout(() => {
				this._debugLog('[RTC CALL DURATION TIMER]', { durationMs, state: this._state })
				this.end()
			}, durationMs)
		}
	}

	end(): void {
		this._debugLog('[RTC CALL END]', {
			ended: this._ended,
			ending: this._ending,
			state: this._state,
			hasFeeder: !!this._feeder,
			hasTerminateWaiter: !!this._terminateWaiter,
			queued: this.queued()
		})
		if (this._ended || this._ending) {
			return
		}

		this._ending = true
		// Parar el audio ya, pero NO emitir `ended` todavía: el motor
		// corre en un worker y el stanza `terminate` sale asíncrono.
		// Emitir `ended` al instante hacía que el caller desconectara
		// el cliente y matara el worker antes de que el terminate
		// saliera: el peer quedaba en «Reconectando…» sin colgar.
		try {
			this._feeder?.stop()
		} catch {}

		try {
			this._videoFeeder?.stop()
		} catch {}

		const waiter = this._terminateWaiter
		if (!waiter) {
			try {
				this.engine.endCall(0, true)
			} catch {}

			this._debugLog('[RTC TERMINATE WAITER MISSING]', { state: this._state })
			this._forceEnd('local_end')
			return
		}

		let settled = false
		const startedAt = Date.now()
		const finish = (how: string): void => {
			if (settled) {
				this._debugLog('[RTC TERMINATE WAIT LATE]', { how, waitMs: Date.now() - startedAt })
				return
			}

			settled = true
			clearTimeout(timer)
			this._debugLog('[RTC TERMINATE WAIT DONE]', { how, waitMs: Date.now() - startedAt })
			this._forceEnd('local_end')
		}

		const timer = setTimeout(() => finish('timeout-4s'), 4000)
		if (typeof timer.unref === 'function') {
			timer.unref()
		}

		// Registrar la espera del ack ANTES de endCall: el motor puede
		// emitir el terminate (y llegar su ack) durante la propia
		// llamada a endCall. Registrarla después obligaba a reusar un
		// ack cacheado, y el ack cacheado podía ser el de un terminate
		// previo a conectar (a otro dispositivo): el colgado se daba
		// por confirmado sin que el terminate final saliera.
		let ackPromise: Promise<unknown>
		try {
			ackPromise = Promise.resolve(waiter())
		} catch {
			ackPromise = Promise.reject(new Error('terminate waiter failed'))
		}

		try {
			const endResult = this.engine.endCall(0, true)
			this._debugLog('[RTC ENGINE ENDCALL]', { result: typeof endResult === 'number' ? endResult : null })
		} catch (err: any) {
			this._debugLog('[RTC ENGINE ENDCALL ERROR]', { message: String(err?.message || err).slice(0, 200) })
		}

		void ackPromise.then(
			() => finish('ack'),
			() => finish('waiter-error')
		)
	}

	/**
	 * Evento de fin del motor mientras colgamos localmente: no es
	 * confirmación remota, es el eco local de endCall. Forzar el fin
	 * aquí cerraba relays y desconectaba antes de que el terminate
	 * saliera como stanza (peer en «Reconectando…»). Se da una gracia
	 * corta para que salga y llegue su ack; si no, el timeout del
	 * waiter (4 s) o esta gracia cierran igual.
	 */
	_remoteEndDuringEnding(): void {
		this._debugLog('[RTC REMOTE END DURING ENDING]', { state: this._state, ended: this._ended })
		if (this._ended || this._endingGraceTimer) {
			return
		}

		this._endingGraceTimer = setTimeout(() => {
			this._endingGraceTimer = null
			this._forceEnd('local_end')
		}, 1500)
		if (typeof this._endingGraceTimer.unref === 'function') {
			this._endingGraceTimer.unref()
		}
	}

	/** Alias explícito de `end()` para callers que cuelgan. */
	hangUp(): void {
		this._debugLog('[RTC CALL HANGUP]', { ended: this._ended, ending: this._ending, state: this._state })
		this.end()
	}

	mute(muted: boolean): void {
		try {
			this.engine.setMute(muted)
		} catch {}
	}

	waitForEnd(): Promise<string> {
		return this._endPromise
	}

	_attachFeeder(feeder: AudioFeeder): void {
		this._feeder = feeder
	}

	play(source: string): boolean {
		this._clearIdleTimer()
		this._playlist = []
		if (this._feeder) {
			const hadCurrent = !!this._feeder.currentTrack
			this._feeder.clearPlaylist()
			this._feeder.enqueue(source)
			if (hadCurrent) {
				this._feeder.skip()
			}

			return true
		}

		this._playlist.push(source)
		return false
	}

	enqueue(source: string | string[]): number {
		this._clearIdleTimer()
		if (this._feeder) {
			return this._feeder.enqueue(source)
		}

		const tracks = Array.isArray(source) ? source : [source]
		for (const track of tracks) {
			if (track) {
				this._playlist.push(track)
			}
		}

		return this._playlist.length
	}

	skip(): boolean {
		return this._feeder?.skip() ?? false
	}

	queued(): number {
		return this._feeder?.playlistLength ?? this._playlist.length
	}

	nowPlaying(): string | null {
		return this._feeder?.currentTrack ?? null
	}

	_attachVideoFeeder(feeder: VideoFeeder): void {
		this._videoFeeder = feeder
	}

	playVideo(source: string): boolean {
		this._videoPlaylist = []
		if (this._videoFeeder) {
			const hadCurrent = !!this._videoFeeder.currentTrack
			this._videoFeeder.clearPlaylist()
			this._videoFeeder.enqueue(source)
			if (hadCurrent) {
				this._videoFeeder.skip()
			}

			return true
		}

		this._videoPlaylist.push(source)
		return false
	}

	enqueueVideo(source: string | string[]): number {
		if (this._videoFeeder) {
			return this._videoFeeder.enqueue(source)
		}

		const tracks = Array.isArray(source) ? source : [source]
		for (const track of tracks) {
			if (track) {
				this._videoPlaylist.push(track)
			}
		}

		return this._videoPlaylist.length
	}

	skipVideo(): boolean {
		return this._videoFeeder?.skip() ?? false
	}

	queuedVideo(): number {
		return this._videoFeeder?.playlistLength ?? this._videoPlaylist.length
	}

	nowPlayingVideo(): string | null {
		return this._videoFeeder?.currentTrack ?? null
	}

	isVideo(): boolean {
		return this._video
	}

	startScreenShare(): unknown {
		if (!this._video) {
			throw new Error('screen share needs a video call: pass video: true, or screenShare: true which implies it')
		}

		this._screenShare = true
		try {
			return this.engine.startScreenShare()
		} catch {
			return undefined
		}
	}

	stopScreenShare(): unknown {
		this._screenShare = false
		try {
			return this.engine.stopScreenShare()
		} catch {
			return undefined
		}
	}

	isScreenShare(): boolean {
		return this._screenShare
	}

	_onVideoTrackStart(track: string): void {
		this.emit('videotrack', track)
	}

	_onVideoTrackEnd(track: string): void {
		this.emit('videotrackend', track)
	}

	_clearIdleTimer(): void {
		if (this._idleTimer) {
			clearTimeout(this._idleTimer)
			this._idleTimer = null
		}
	}

	_onTrackStart(track: string): void {
		this._clearIdleTimer()
		this.emit('track', track)
	}

	_onTrackEnd(track: string): void {
		this.emit('trackend', track)
	}

	_onPlaylistIdle(): void {
		this._debugLog('[RTC CALL PLAYLIST IDLE]', {
			endWhenQueueEmpty: this._endWhenQueueEmpty,
			idleGraceMs: this._idleGraceMs,
			state: this._state
		})
		this.emit('idle')
		if (!this._endWhenQueueEmpty) {
			return
		}

		this._clearIdleTimer()
		this._idleTimer = setTimeout(() => {
			this._idleTimer = null
			if (this._feeder?.playlistLength || this._feeder?.currentTrack) {
				this._debugLog('[RTC CALL IDLE END BLOCKED]', {
					playlistLength: this._feeder?.playlistLength ?? 0,
					hasCurrentTrack: !!this._feeder?.currentTrack
				})
				return
			}

			this._debugLog('[RTC CALL IDLE END]', { state: this._state })
			this.end()
		}, this._idleGraceMs)
	}

	_updateState(state: number): void {
		const seenNonIdleState = this._seenNonIdleState
		if (state !== CallState.Idle) {
			this._seenNonIdleState = true
		}

		this._state = state as CallStateValue
		this.emit('state', this._state)
		if (state === CallState.PreacceptReceived) {
			this.emit('ringing')
		} else if (state === CallState.Active) {
			this.emit('connected')
			if (this._screenShare) {
				try {
					this.engine.startScreenShare()
				} catch {}
			}
		} else if (shouldForceEndOnCallState(state, seenNonIdleState)) {
			this._forceEnd('ended')
		}
	}

	_emitAudio(pcm: Float32Array): void {
		// Copia: el chunk es una vista al heap del WASM y el siguiente
		// tick lo sobrescribe; quien graba necesita el PCM estable.
		this.emit('audio', pcm.slice())
	}

	_forceEnd(reason: string): void {
		this._debugLog('[RTC CALL FORCE END]', { reason, alreadyEnded: this._ended, state: this._state })
		if (this._ended) {
			return
		}

		this._ended = true
		if (this._endingGraceTimer) {
			clearTimeout(this._endingGraceTimer)
			this._endingGraceTimer = null
		}

		this._clearIdleTimer()
		// Sin esto el feeder seguía emitiendo silencio (y su timer
		// vivo) tras colgar, terminara la llamada como terminara.
		try {
			this._feeder?.stop()
		} catch {}

		try {
			this._videoFeeder?.stop()
		} catch {}

		if (this._endTimer) {
			clearTimeout(this._endTimer)
			this._endTimer = null
		}

		this.emit('ended', reason)
		this._endResolver(reason)
	}
}

interface PendingIncomingSession {
	incoming: VoipIncomingCall
	call: ActiveCall
	ended: boolean
	createdAt: number
}

interface GroupCallMember {
	id: string | undefined
	pn: string | undefined
	lid: string | undefined
}

/**
 * Cliente VoIP sobre un socket de Baileys ya autenticado. No abre sesión
 * propia: usa el socket que se le pasa (no hay segundo emparejamiento).
 */
export class VoipClient {
	private _config: VoipClientOptions
	private _log: (...args: any[]) => void
	private _engine: WasmEngine | null = null
	private _relay: RelayRtcTransport | null = null
	private _signaling: SignalingBridge | null = null
	private _sock: SocketClient
	private _activeCall: ActiveCall | null = null
	private _externalSocket: boolean
	private _capturePtr = 0
	private _captureChunkBytes = 0
	private _captureSampleRate = 16000
	private _captureChannels = 1
	private _captureFramesPerChunk = 320
	private _feeder: AudioFeeder | null = null
	private _videoFeeder: VideoFeeder | null = null
	private _wsCallHandler: ((node: any) => void) | null = null
	private _wsReceiptHandler: ((node: any) => void) | null = null
	private _captureStartRequested = false
	private _audioStartTimer: ReturnType<typeof setTimeout> | null = null
	private _videoFeederMode: 'camera' | 'desktop' | null = null
	private _incomingCallHandler: VoipIncomingCallHandler | null = null
	/** Offers ya decididos (callId -> ms): el stanza puede repetirse. */
	private _handledIncomingOffers = new Map<string, number>()
	/** Llamadas ignoradas/rechazadas: su señalización no entra al motor. */
	private _droppedIncomingCalls = new Map<string, number>()
	/** Sesión entrante registrada al llegar el offer, antes de decidir. */
	private _pendingIncoming = new Map<string, PendingIncomingSession>()
	_poolReserved = false

	constructor(config: VoipClientOptions = {}) {
		this._config = config
		this._log =
			typeof config.logger === 'function'
				? config.logger
				: config.debug
					? (...args: any[]) => console.log(...args)
					: () => {}

		this._sock = config.socket || config.sock || config.conn || null
		this._externalSocket = !!this._sock
		this._incomingCallHandler = typeof config.onIncomingCall === 'function' ? config.onIncomingCall : null
	}

	/**
	 * Autoresponder: registra (o quita con null) el handler que
	 * decide accept/reject/ignore por cada offer entrante. Solo
	 * actúa sin llamada activa: con una en curso, el offer ajeno se
	 * ignora (una llamada por sesión). Para grabar el PCM entrante
	 * el cliente debe crearse con `receiveAudio: true`.
	 */
	setIncomingCallHandler(handler: VoipIncomingCallHandler | null): void {
		this._incomingCallHandler = typeof handler === 'function' ? handler : null
	}

	get hasIncomingCallHandler(): boolean {
		return !!this._incomingCallHandler
	}

	get activeCall(): ActiveCall | null {
		return this._activeCall
	}

	/** Llamada entrante registrada y aún sin aceptar/rechazar. */
	get pendingIncomingCall(): ActiveCall | null {
		return this._pendingIncoming.values().next().value?.call ?? null
	}

	/**
	 * Al terminar la llamada, parar feeder/captura/playback y cerrar
	 * relays sin esperar a disconnect(): si el caller no desconecta,
	 * el motor y los relays seguían vivos sobre el socket del bot y
	 * la siguiente llamada (o los mensajes) pagaban ese CPU.
	 */
	private _wireTerminateWaiter(call: ActiveCall): void {
		call._debugLog = this._log
		call._terminateWaiter = () =>
			this._signaling ? this._signaling.waitForTerminateAck(call.callId, 4000) : Promise.resolve(null)
	}

	private _listenerCounts(): Record<string, number> {
		const count = (emitter: any, event: string): number => {
			try {
				return typeof emitter?.listenerCount === 'function' ? emitter.listenerCount(event) : -1
			} catch {
				return -1
			}
		}

		return {
			wsCall: count(this._sock?.ws, 'CB:call'),
			wsReceipt: count(this._sock?.ws, 'CB:receipt'),
			wsNotification: count(this._sock?.ws, 'CB:notification'),
			evMessagesUpsert: count(this._sock?.ev, 'messages.upsert'),
			evChatsUpdate: count(this._sock?.ev, 'chats.update')
		}
	}

	private _cleanupCallResources(): void {
		this._log('[RTC CLEANUP CALL RESOURCES]', {
			hasFeeder: !!this._feeder,
			hasRelay: !!this._relay,
			relayStats: this._relay?.getStats() ?? null,
			listeners: this._listenerCounts()
		})
		this._captureStartRequested = false
		if (this._audioStartTimer) {
			clearTimeout(this._audioStartTimer)
			this._audioStartTimer = null
		}

		try {
			this._feeder?.stop()
		} catch {}

		this._feeder = null
		try {
			this._videoFeeder?.stop()
		} catch {}

		this._videoFeeder = null
		this._videoFeederMode = null
		try {
			this._engine?.stopAudioPlaybackLoop?.()
		} catch {}

		void this._relay?.closeAll()
	}

	private _discardPendingIncoming(reason: string, sendTerminate = false): void {
		if (!this._pendingIncoming.size) {
			return
		}

		for (const session of this._pendingIncoming.values()) {
			session.ended = true
			this._droppedIncomingCalls.set(session.incoming.callId, Date.now())
			session.call._forceEnd(reason)
		}

		this._pendingIncoming.clear()
		if (!this._activeCall) {
			try {
				this._engine?.endCall?.(0, sendTerminate)
			} catch {}
		}
	}

	private _cleanupActiveCall(reason: string): void {
		this._discardPendingIncoming(reason)
		const hadActiveCall = !!this._activeCall
		try {
			this._activeCall?._forceEnd(reason)
		} catch {}

		if (hadActiveCall) {
			try {
				this._engine?.endCall?.(0, true)
			} catch {}
		}

		try {
			this._feeder?.stop()
		} catch {}

		this._feeder = null
		try {
			this._videoFeeder?.stop()
		} catch {}

		this._videoFeeder = null
		this._videoFeederMode = null
		try {
			this._engine?.releaseVideoFrameBuffer?.()
		} catch {}

		if (this._audioStartTimer) {
			clearTimeout(this._audioStartTimer)
			this._audioStartTimer = null
		}

		this._captureStartRequested = false
		this._activeCall = null
	}

	async connect(): Promise<void> {
		if (!this._sock) {
			throw new Error(
				'VoipClient needs the socket you are already logged in with: new VoipClient({ socket: sock }). It never opens a session of its own, so there is no second pairing or QR scan.'
			)
		}

		if (!this._sock.ws) {
			throw new Error('the socket has no websocket yet; call connect() once connection.update reports "open"')
		}

		await this._initVoipStack()
	}

	async attach(socket: SocketClient): Promise<void> {
		if (!socket) {
			throw new Error('attach needs the reconnected socket')
		}

		this._detachSocketHandlers()
		this._sock = socket
		this._externalSocket = true
		this._signaling?.setSocket?.(socket)
		this._bindSocketHandlers()
	}

	async call(phoneNumber: string, opts: VoipCallOptions = {}): Promise<ActiveCall> {
		if (!this._engine || !this._signaling) {
			throw new Error('Not connected. Call connect() first.')
		}

		this._cleanupActiveCall('replaced')
		const targetNumber = phoneNumber.replace(/\D/g, '')
		if (!targetNumber) {
			throw new Error('Nomor target tidak valid.')
		}

		const targetPnJid = `${targetNumber}@s.whatsapp.net`
		const durationMs = opts.durationMs ?? 120000
		const audioSource = opts.audioSource ?? 'silence'
		const peerLid = await this._signaling.resolveLid(targetPnJid)
		if (!peerLid) {
			throw new Error('No se pudo resolver el LID del peer: revisa que el número sea válido y tenga WhatsApp.')
		}

		const peerJid = peerLid
		const peerPn = targetPnJid
		const isLidCall = true
		for (const jid of [targetPnJid, peerLid]) {
			try {
				await this._sock.presenceSubscribe(jid)
			} catch {}
		}

		await new Promise(resolve => setTimeout(resolve, 150))
		let peerDeviceJids: string[] = []
		try {
			peerDeviceJids = await this._signaling.discoverPeerDevices(peerLid)
		} catch (err: any) {
			this._log('[RTC DISCOVER DEVICES ERROR]', err?.message || err)
		}

		// Solo dispositivos del propio LID: uno ajeno o raro hacía que el motor
		// rechazara antes del offer (70008). Sin válidos, fallback al :0.
		const sanitizedDevices = sanitizeVoipPeerDeviceList(peerLid, peerDeviceJids, jidDecode)
		const deviceList = sanitizedDevices.length
			? sanitizedDevices
			: sanitizeVoipPeerDeviceList(peerLid, [peerLid], jidDecode)
		try {
			await this._signaling.ensureSessionsForPeers(deviceList)
		} catch (err: any) {
			this._log('[RTC ENSURE SESSIONS WARNING]', err?.message || err)
		}

		await new Promise(resolve => setTimeout(resolve, 100))
		let tcToken: Buffer | null | undefined = undefined
		try {
			this._signaling.issueTcToken(peerLid).catch((err: any) => {
				this._log('[RTC ISSUE TC TOKEN ASYNC ERROR]', err?.message || err)
			})
			// Con caché devuelve al instante; sin token (peer nuevo) espera
			// hasta VOIP_TC_TOKEN_WAIT_MS en vez de arrancar vacío a los 1,5 s.
			tcToken = await waitForVoipTcToken(
				this._signaling.ensureTcToken(peerLid, targetPnJid).catch((err: any) => {
					this._log('[RTC ENSURE TC TOKEN ERROR]', err?.message || err)
					return null
				})
			)
		} catch (err: any) {
			this._log('[RTC TC TOKEN FAST PATH ERROR]', err?.message || err)
		}

		if (!tcToken?.length) {
			this._log(`[RTC TC TOKEN WARNING] sin TC token tras esperar ${VOIP_TC_TOKEN_WAIT_MS} ms; startCall va sin token.`)
			tcToken = undefined
		}

		const callId = ('00' + randomBytes(16).toString('hex').slice(2)).toUpperCase()
		const call = new ActiveCall(callId, this._engine, durationMs)
		call._audioSource = audioSource
		call._audioStartDelayMs = Number(opts.audioStartDelayMs ?? opts.audioDelayMs ?? 1800) || 0
		call._playlist = Array.isArray(opts.playlist) ? opts.playlist.filter(Boolean) : []
		call._endWhenQueueEmpty = opts.endWhenQueueEmpty ?? true
		call._idleGraceMs = Number(opts.idleGraceMs ?? 0) || 0
		call._screenShare = !!opts.screenShare
		call._video = !!(opts.video ?? opts.isVideo) || call._screenShare
		call._videoSource = opts.videoSource ?? 'black'
		call._videoPlaylist = Array.isArray(opts.videoPlaylist) ? opts.videoPlaylist.filter(Boolean) : []
		this._activeCall = call
		this._wireTerminateWaiter(call)
		call.once('ended', () => {
			if (this._activeCall === call) {
				this._activeCall = null
				this._cleanupCallResources()
			}
		})
		call.once('error', () => {
			if (this._activeCall === call) {
				this._activeCall = null
			}
		})
		this._log('[RTC START CALL PARAMS]', {
			peerServer: jidServerOf(peerJid),
			devices: deviceList.length,
			isLidCall,
			hasPeerPn: !!peerPn,
			hasPeerLid: !!peerLid,
			hasTcToken: !!tcToken,
			tcTokenLength: tcToken?.length || 0
		})
		try {
			const startParams = {
				peerJid,
				peerPn,
				peerList: deviceList,
				callId,
				isVideo: call._video,
				isLidCall,
				isFromDialer: false,
				extraData: tcToken ?? undefined
			}
			let startResult = this._engine.startCall(startParams)
			this._log('[RTC START CALL RESULT]', startResult)

			if (startResult !== 0 && startResult !== undefined && startResult !== null) {
				// Resultado distinto de 0 (p. ej. 70008 con una llamada anterior
				// aún viva en el motor): sin offer no hay timbre, y dejarlo pasar
				// crea una llamada zombie. Cerrar en el motor y reintentar una vez.
				try {
					this._engine.endCall?.(0, true)
				} catch {}

				await new Promise(resolve => setTimeout(resolve, 500))

				startResult = this._engine.startCall(startParams)
				this._log('[RTC START CALL RESULT RETRY]', startResult)

				if (startResult !== 0 && startResult !== undefined && startResult !== null) {
					throw buildVoipStartCallError(Number(startResult), {
						hasTcToken: !!tcToken,
						deviceCount: deviceList.length
					})
				}
			}
		} catch (err) {
			if (this._activeCall === call) {
				this._activeCall = null
			}

			try {
				call._forceEnd('start_call_failed')
			} catch {}

			throw err
		}

		return call
	}

	async callGroup(groupJid: string, opts: VoipGroupCallOptions = {}): Promise<ActiveCall> {
		if (!this._engine || !this._signaling) {
			throw new Error('Not connected. Call connect() first.')
		}

		if (typeof groupJid !== 'string' || !groupJid.endsWith('@g.us')) {
			throw new Error(`${JSON.stringify(groupJid)} is not a group jid`)
		}

		this._cleanupActiveCall('replaced')
		const metadata = opts.metadata ?? (await this._sock.groupMetadata(groupJid))
		const selfPn = toBareJid(this._sock.authState?.creds?.me?.id ?? this._sock.user?.id ?? '')
		let selfLid = toBareJid(this._sock.authState?.creds?.me?.lid ?? this._sock.user?.lid ?? '')
		if (!selfLid && selfPn) {
			// Sin LID propio en creds, el bot se incluía a sí mismo en la
			// llamada cuando su participante no traía phoneNumber.
			selfLid = toBareJid((await this._signaling.resolveLid(selfPn).catch(() => undefined)) ?? '')
		}

		const isSelf = (member: GroupCallMember): boolean =>
			[member.id, member.pn, member.lid].some(jid => jid && (jid === selfPn || jid === selfLid))
		const members: GroupCallMember[] = (metadata?.participants ?? [])
			.map((participant: any) => {
				const id = toBareJid(participant.id ?? participant.jid ?? '')
				const pn = toBareJid(participant.phoneNumber ?? (id && !id.endsWith('@lid') ? id : ''))
				const lid = toBareJid(participant.lid ?? (id?.endsWith('@lid') ? id : ''))
				return { id, pn, lid }
			})
			.filter((member: GroupCallMember) => (member.pn || member.lid) && !isSelf(member))
		const wanted: GroupCallMember[] =
			Array.isArray(opts.participants) && opts.participants.length
				? opts.participants
						.map(toBareJid)
						.filter((jid): jid is string => !!jid)
						.map(jid => {
							const known = members.find(member => member.id === jid || member.pn === jid || member.lid === jid)
							return (
								known ?? {
									id: jid,
									pn: jid.endsWith('@lid') ? '' : jid,
									lid: jid.endsWith('@lid') ? jid : ''
								}
							)
						})
						.filter(member => !isSelf(member))
				: members
		if (!wanted.length) {
			throw new Error(`no one to call in ${groupJid}`)
		}

		const resolved: GroupCallResolvedMember[] = []
		const seenMembers = new Set<string>()
		for (const member of wanted) {
			let lid = member.lid
			let pn = member.pn
			if (!lid && pn) {
				lid = await this._signaling.resolveLid(pn).catch(() => undefined)
			}

			if (!pn && lid) {
				try {
					pn = toBareJid((await this._sock.signalRepository?.lidMapping?.getPNForLID?.(lid)) ?? '')
				} catch {}
			}

			// Solo entran miembros con LID resuelto: el motor direcciona la
			// llamada de grupo por LID y un miembro solo-PN desalineaba los
			// arreglos paralelos (status -1).
			if (!lid || seenMembers.has(lid) || lid === selfLid || (pn && pn === selfPn)) {
				continue
			}

			seenMembers.add(lid)
			let devices: string[] = []
			try {
				devices = await this._signaling.discoverPeerDevices(lid)
			} catch (err: any) {
				this._log('[RTC GROUP DISCOVER DEVICES ERROR]', err?.message || err)
			}

			resolved.push({ pn: pn || undefined, lid, devices })
		}

		if (!resolved.length) {
			throw new Error(`could not resolve a LID for anyone in ${groupJid}`)
		}

		const { pnUserJids, lidUserJids, deviceJidsCsv } = buildGroupCallParticipantArrays(resolved)

		const flatDevices = deviceJidsCsv.join(',').split(',').filter(Boolean)
		try {
			await this._signaling.ensureSessionsForPeers(flatDevices)
		} catch (err: any) {
			this._log('[RTC GROUP ENSURE SESSIONS WARNING]', err?.message || err)
		}

		const mode = resolveGroupCallMode(opts)
		if (mode.isLightWeight && resolved.length < 2) {
			// Con un solo participante el motor convierte el chat de voz
			// en llamada 1:1 al peer (offer a @lid, sin group_info ni
			// lobby @call). El lobby ligero necesita al menos dos.
			// Antes de crear la llamada: lanzar con `_activeCall` ya
			// puesto dejaba una llamada zombie en el cliente.
			throw new Error('voice chat needs at least two participants')
		}

		const callId = ('00' + randomBytes(16).toString('hex').slice(2)).toUpperCase()
		const call = new ActiveCall(callId, this._engine, opts.durationMs ?? 120000)
		call._audioSource = opts.audioSource ?? 'silence'
		call._audioStartDelayMs = Number(opts.audioStartDelayMs ?? opts.audioDelayMs ?? 1800) || 0
		call._playlist = Array.isArray(opts.playlist) ? opts.playlist.filter(Boolean) : []
		call._endWhenQueueEmpty = opts.endWhenQueueEmpty ?? true
		call._idleGraceMs = Number(opts.idleGraceMs ?? 0) || 0
		call._screenShare = !!opts.screenShare
		call._video = !!(opts.video ?? opts.isVideo) || call._screenShare
		call._videoSource = opts.videoSource ?? 'black'
		call._videoPlaylist = Array.isArray(opts.videoPlaylist) ? opts.videoPlaylist.filter(Boolean) : []
		call.groupJid = groupJid
		this._activeCall = call
		this._wireTerminateWaiter(call)
		call.once('ended', () => {
			if (this._activeCall === call) {
				this._activeCall = null
				this._cleanupCallResources()
			}
		})

		const participantCounts = {
			members: resolved.length,
			withPn: pnUserJids.filter(Boolean).length,
			withLid: lidUserJids.filter(Boolean).length,
			devices: deviceJidsCsv.join(',').split(',').filter(Boolean).length,
			voiceChat: mode.isLightWeight
		}
		this._log('[RTC START GROUP CALL PARAMS]', participantCounts)
		const confirmTimeoutMs =
			Number(opts.confirmTimeoutMs) > 0 ? Number(opts.confirmTimeoutMs) : VOIP_VOICE_CHAT_CONFIRM_TIMEOUT_MS
		// La espera del ack se registra ANTES de arrancar: el motor emite
		// el offer en cuanto startGroupCall acepta, y un ack 412 rápido
		// no debe perderse entre el arranque y la espera.
		const ackPromise = mode.isLightWeight ? this._signaling.waitForOfferAck(callId, confirmTimeoutMs) : null
		try {
			const startResult = this._engine.startGroupCall({
				pnUserJids,
				lidUserJids,
				deviceJidsCsv,
				callId,
				isVideo: call._video,
				groupJid,
				isLightWeight: mode.isLightWeight,
				lobbyEntryType: mode.lobbyEntryType,
				chatName: metadata?.subject ?? ''
			})
			this._log('[RTC START GROUP CALL RESULT]', startResult)
			if (startResult !== 0) {
				throw new Error(
					`startGroupCall failed with status ${startResult} ` +
						`(members=${participantCounts.members} pn=${participantCounts.withPn} ` +
						`lid=${participantCounts.withLid} devices=${participantCounts.devices})`
				)
			}

			if (mode.isLightWeight && ackPromise) {
				// startGroupCall=0 solo dice que el motor aceptó: el
				// lobby existe cuando el ack del offer viene limpio y
				// el motor marca Active. Sin eso (ack 412, timeout del
				// watchdog, fin prematuro) no se anuncia éxito y el
				// cliente se desconecta entero: motor y handlers fuera,
				// sin procesar el lobby de otro usuario.
				try {
					await waitForVoipVoiceChatConfirmation(call, ackPromise, confirmTimeoutMs)
				} catch (err: any) {
					this._log('[RTC VOICE CHAT NOT CONFIRMED]', {
						ackError: err?.ackError ?? null,
						timedOut: !!err?.timedOut
					})
					this.disconnect()
					throw err
				}

				this._log('[RTC VOICE CHAT CONFIRMED]', { members: participantCounts.members })
			}
		} catch (err) {
			if (this._activeCall === call) {
				this._activeCall = null
			}

			try {
				call._forceEnd('start_group_call_failed')
			} catch {}

			throw err
		}

		return call
	}

	async joinGroupCall(invite: VoipCallInvite, opts: VoipCallOptions = {}): Promise<ActiveCall> {
		if (!this._engine || !this._signaling) {
			throw new Error('Not connected. Call connect() first.')
		}

		const callId = invite?.callId ?? invite?.id
		const groupJid = invite?.groupJid ?? invite?.from
		const callCreatorJid = invite?.callCreatorJid ?? invite?.creator ?? invite?.from
		if (!callId || !callCreatorJid) {
			throw new Error('joinGroupCall needs at least { callId, callCreatorJid } from the incoming offer')
		}

		this._cleanupActiveCall('replaced')
		const call = new ActiveCall(callId, this._engine, opts.durationMs ?? 0)
		call._audioSource = opts.audioSource ?? 'silence'
		call._audioStartDelayMs = Number(opts.audioStartDelayMs ?? opts.audioDelayMs ?? 1800) || 0
		call._playlist = Array.isArray(opts.playlist) ? opts.playlist.filter(Boolean) : []
		call._endWhenQueueEmpty = opts.endWhenQueueEmpty ?? true
		call._idleGraceMs = Number(opts.idleGraceMs ?? 0) || 0
		call._screenShare = !!opts.screenShare
		call._video = !!(opts.video ?? opts.isVideo) || call._screenShare
		call._videoSource = opts.videoSource ?? 'black'
		call._videoPlaylist = Array.isArray(opts.videoPlaylist) ? opts.videoPlaylist.filter(Boolean) : []
		call.groupJid = groupJid
		this._activeCall = call
		this._wireTerminateWaiter(call)
		call.once('ended', () => {
			if (this._activeCall === call) {
				this._activeCall = null
				this._cleanupCallResources()
			}
		})
		try {
			const result = this._engine.joinOngoingCall({
				callId,
				callCreatorJid,
				initialPeerJid: invite?.initialPeerJid ?? callCreatorJid,
				pnUserJids: invite?.pnUserJids ?? [],
				lidUserJids: invite?.lidUserJids ?? [],
				deviceJidsCsv: invite?.deviceJidsCsv ?? [],
				groupJid: groupJid ?? '',
				isVideo: call._video,
				joinAndAccept: opts.joinAndAccept ?? true,
				chatName: invite?.chatName ?? ''
			})
			this._log('[RTC JOIN CALL RESULT]', result)
			if (result !== 0) {
				throw new Error(`joinOngoingCall failed with status ${result}`)
			}
		} catch (err) {
			if (this._activeCall === call) {
				this._activeCall = null
			}

			try {
				call._forceEnd('join_call_failed')
			} catch {}

			throw err
		}

		return call
	}

	acceptCall(isMicEnabled = true): unknown {
		return this._engine?.acceptCall(isMicEnabled, false)
	}

	/** Rechaza/cuelga la llamada entrante en curso (terminate). */
	rejectCall(): void {
		this._engine?.endCall(0, true)
	}

	disconnect(): void {
		const call = this._activeCall
		this._log('[RTC CLIENT DISCONNECT]', {
			hasActiveCall: !!call,
			callEnded: call?._ended ?? null,
			callEnding: call?._ending ?? null,
			callState: call?.state ?? null,
			listeners: this._listenerCounts()
		})
		if (call && !call._ended) {
			// Colgar primero y destruir después: destruir el motor al
			// instante mataba el worker antes de que emitiera el
			// stanza `terminate` y el peer quedaba «Reconectando…».
			// `end()` espera el ack (tope 4 s) y recién ahí emite
			// `ended`; la destrucción va tras ese evento o el tope.
			let tornDown = false
			const teardown = (how = 'ended'): void => {
				if (tornDown) {
					this._log('[RTC CLIENT TEARDOWN LATE]', { how })
					return
				}

				tornDown = true
				clearTimeout(timer)
				this._log('[RTC CLIENT TEARDOWN]', { how, listeners: this._listenerCounts() })
				this._teardown()
			}

			const timer = setTimeout(() => teardown('timeout-4.5s'), 4500)
			if (typeof timer.unref === 'function') {
				timer.unref()
			}

			call.once('ended', () => teardown('ended'))
			call.end()
			return
		}

		this._teardown()
	}

	private _teardown(): void {
		this._log('[RTC CLIENT TEARDOWN START]', {
			hasActiveCall: !!this._activeCall,
			hasEngine: !!this._engine,
			hasRelay: !!this._relay,
			relayStats: this._relay?.getStats() ?? null,
			listeners: this._listenerCounts()
		})
		this._discardPendingIncoming('disconnect')
		this._activeCall?._forceEnd('disconnect')
		this._activeCall = null
		this._captureStartRequested = false
		try {
			this._feeder?.stop()
		} catch {}

		this._feeder = null
		try {
			this._videoFeeder?.stop()
		} catch {}

		this._videoFeeder = null
		this._videoFeederMode = null
		if (this._audioStartTimer) {
			clearTimeout(this._audioStartTimer)
			this._audioStartTimer = null
		}

		try {
			this._signaling?.dispose?.()
		} catch {}

		this._detachSocketHandlers()
		void this._relay?.closeAll()
		this._engine?.destroy()
		if (!this._externalSocket) {
			this._sock?.end?.()
		}

		this._engine = null
		this._relay = null
		this._signaling = null
		if (!this._externalSocket) {
			this._sock = null
		}
	}

	resetCallState(): void {
		const hadActiveCall = !!this._activeCall
		this._cleanupActiveCall('reset')
		if (!hadActiveCall) {
			try {
				this._engine?.endCall?.(0, true)
			} catch {}
		}
	}

	private async _initVoipStack(): Promise<void> {
		if (!this._sock) {
			throw new Error('Socket Baileys belum tersedia.')
		}

		this._signaling = new SignalingBridge({
			sock: this._sock,
			logger: this._config.logger,
			debug: this._config.debug
		})
		await this._signaling.init()
		const signaling = this._signaling
		this._relay = new RelayRtcTransport({
			onTransportMessage: (data, ip, port) => this._engine?.handleOnTransportMessage(data, ip, port),
			onIceRtt: (rttMs, ip, port) => this._engine?.updateIceRtt(rttMs, ip, port),
			logger: this._log
		})
		this._engine = new WasmEngine({
			audioPlaybackLoop: this._config.receiveAudio !== false,
			pthreadPoolSize: this._config.pthreadPoolSize,
			callbacks: {
				onSignalingXmpp: (peerJid, callId, xmlPayload) => {
					this._log('[RTC WASM SIGNALING XMPP]', {
						peerServer: jidServerOf(peerJid),
						payloadLength: xmlPayload?.length || 0
					})
					return signaling.sendSignaling(peerJid, callId, xmlPayload)
				},
				onCallEvent: (eventType, eventData) => this._handleCallEvent(eventType, eventData),
				sendDataToRelay: (data, ip, port) => this._relay?.send(data, ip, port),
				onAudioCaptureInit: config => this._handleAudioCaptureInit(config),
				onAudioCaptureStart: () => this._handleAudioCaptureStart(),
				onAudioCaptureStop: () => this._handleAudioCaptureStop(),
				onAudioPlaybackData: audioData => this._activeCall?._emitAudio(audioData),
				onVideoCaptureStart: config => this._handleVideoCaptureStart(config),
				onVideoCaptureStop: () => this._handleVideoCaptureStop(),
				onDesktopCaptureStart: config => this._handleDesktopCaptureStart(config),
				onDesktopCaptureStop: () => this._handleDesktopCaptureStop(),
				cryptoHkdf: computeHkdf,
				hmacSha256: computeHmacSha256
			}
		})
		await this._engine.initialize()
		signaling.attachEngine(this._engine)
		const selfPnJidRaw =
			this._sock.authState?.creds?.me?.id ||
			this._sock.authState?.creds?.me?.jid ||
			this._sock.user?.id ||
			this._sock.user?.jid
		const selfPnJid = toBareJid(selfPnJidRaw)
		const selfLidJid = toBareJid(this._sock.authState?.creds?.me?.lid || this._sock.authState?.creds?.me?.lidJid || '')
		if (!selfPnJid) {
			throw new Error('Tidak bisa membaca JID bot dari socket utama.')
		}

		// selfJid es el dispositivo propio (con :device); pasar el PN
		// pelado hacía que el motor no reconociera el offer entrante
		// dirigido a este dispositivo y nunca llegaba ReceivedCall.
		const selfDeviceJid = String(selfPnJidRaw || selfPnJid)
		this._log('[RTC SELF JID]', {
			hasSelfPn: !!selfPnJid,
			hasSelfLid: !!selfLidJid,
			selfHasDevice: selfDeviceJid.includes(':')
		})
		this._engine.initVoipStack(selfDeviceJid, selfPnJid, selfLidJid ?? '')
		await this._engine.waitForVoipStackReady()
		try {
			this._engine.updateNetworkMedium(2, 0)
		} catch {}

		this._bindSocketHandlers()
	}

	private _detachSocketHandlers(): void {
		const ws = this._sock?.ws
		if (ws?.off) {
			try {
				if (this._wsCallHandler) {
					ws.off('CB:call', this._wsCallHandler)
				}
			} catch {}

			try {
				if (this._wsReceiptHandler) {
					ws.off('CB:receipt', this._wsReceiptHandler)
				}
			} catch {}
		}

		this._wsCallHandler = null
		this._wsReceiptHandler = null
	}

	private _nodeCallInfo(node: any): { callId: string; tag: string } {
		const child = Array.isArray(node?.content) ? node.content[0] : null
		return {
			callId: String(child?.attrs?.['call-id'] ?? child?.attrs?.call_id ?? ''),
			tag: String(child?.tag ?? '')
		}
	}

	/** Router del pool: procesa un nodo CB:call en este cliente. */
	_handleCallNode(node: any): void {
		const signaling = this._signaling
		const engine = this._engine
		if (!signaling || !engine) {
			return
		}

		if (typeof engine.isInitialized === 'function' && !engine.isInitialized()) {
			return
		}

		const { callId: nodeCallId, tag } = this._nodeCallInfo(node)
		this._pruneIncomingCallMaps()
		if (nodeCallId && this._droppedIncomingCalls.has(nodeCallId)) {
			if (tag === 'terminate' || tag === 'reject') {
				this._droppedIncomingCalls.delete(nodeCallId)
			}

			return
		}

		const incoming = parseVoipIncomingOffer(node)
		if (incoming && this._incomingCallHandler) {
			if (this._pendingIncoming.has(incoming.callId) || this._handledIncomingOffers.has(incoming.callId)) {
				return
			}

			if (this._activeCall || this._pendingIncoming.size) {
				// Una llamada por motor: el offer ajeno no entra
				// al motor ni pisa la llamada/sesión en curso.
				this._handledIncomingOffers.set(incoming.callId, Date.now())
				this._droppedIncomingCalls.set(incoming.callId, Date.now())
				return
			}

			this._handledIncomingOffers.set(incoming.callId, Date.now())
			void this._handleIncomingOffer(node, incoming)
			return
		}

		const pending = nodeCallId ? this._pendingIncoming.get(nodeCallId) : undefined
		if (pending) {
			if (tag === 'terminate' || tag === 'reject') {
				pending.ended = true
			}

			// La cola de señalización conserva el orden de llegada:
			// offer (ya encolado al registrar) -> transport/receipts.
			void signaling.processIncomingCall(node, engine, nodeCallId)
			return
		}

		void signaling.processIncomingCall(node, engine, this._activeCall?.callId ?? '')
	}

	/** Router del pool: procesa un receipt de llamada en este cliente. */
	_handleReceiptNode(node: any): void {
		if (!isCallReceiptNode(node)) {
			return
		}

		const signaling = this._signaling
		const engine = this._engine
		if (!signaling || !engine) {
			return
		}

		if (typeof engine.isInitialized === 'function' && !engine.isInitialized()) {
			return
		}

		const { callId } = this._nodeCallInfo(node)
		if (callId && this._droppedIncomingCalls.has(callId)) {
			return
		}

		signaling.processIncomingReceipt(
			node,
			engine,
			callId || this._activeCall?.callId || this.pendingIncomingCall?.callId || ''
		)
	}

	private _bindSocketHandlers(): void {
		if (!this._sock?.ws?.on || this._config.pooled) {
			return
		}

		this._detachSocketHandlers()
		this._wsCallHandler = node => this._handleCallNode(node)
		this._wsReceiptHandler = node => this._handleReceiptNode(node)
		this._sock.ws.on('CB:call', this._wsCallHandler)
		this._sock.ws.on('CB:receipt', this._wsReceiptHandler)
	}

	private _pruneIncomingCallMaps(): void {
		const cutoff = Date.now() - 120000
		for (const map of [this._handledIncomingOffers, this._droppedIncomingCalls]) {
			for (const [callId, at] of map) {
				if (at < cutoff) {
					map.delete(callId)
				}
			}
		}
	}

	private _waitIncomingReady(call: ActiveCall, timeoutMs = 5000): Promise<boolean> {
		const ready = (state: number): boolean =>
			state === CallState.ReceivedCall ||
			state === CallState.AcceptSent ||
			state === CallState.AcceptReceived ||
			state === CallState.Active
		if (ready(call.state)) {
			return Promise.resolve(true)
		}

		if (call._ended || call.state === CallState.Ending || call.state === CallState.ActiveElsewhere) {
			return Promise.resolve(false)
		}

		return new Promise(resolve => {
			const cleanup = (): void => {
				clearTimeout(timer)
				call.off('state', onState)
				call.off('ended', onEnded)
			}

			const finish = (ok: boolean): void => {
				cleanup()
				resolve(ok)
			}

			const onState = (state: number): void => {
				if (ready(state)) {
					finish(true)
				} else if (state === CallState.Ending || state === CallState.ActiveElsewhere) {
					finish(false)
				}
			}

			const onEnded = (): void => finish(false)

			const timer = setTimeout(() => finish(false), timeoutMs)
			if (typeof timer.unref === 'function') {
				timer.unref()
			}

			call.on('state', onState)
			call.once('ended', onEnded)
		})
	}

	/**
	 * Offer entrante con autoresponder: la sesión se registra y el
	 * offer entra al motor de inmediato (preaccept del motor), en
	 * paralelo a la decisión del handler. Antes se esperaba la
	 * decisión con el offer retenido y los transport/receipts se
	 * encolaban antes que el offer: orden invertido y el motor no
	 * concretaba la llamada. Sin JIDs ni callIds en el log.
	 */
	private async _handleIncomingOffer(node: any, incoming: VoipIncomingCall): Promise<void> {
		const signaling = this._signaling
		const engine = this._engine
		const handler = this._incomingCallHandler
		if (!signaling || !engine || !handler) {
			return
		}

		const call = new ActiveCall(incoming.callId, engine, 0)
		call.incoming = true
		call.peerJid = incoming.peerJid
		call.groupJid = incoming.groupJid
		this._wireTerminateWaiter(call)
		const session: PendingIncomingSession = { incoming, call, ended: false, createdAt: Date.now() }
		this._pendingIncoming.set(incoming.callId, session)
		this._log('[RTC INCOMING OFFER REGISTERED]', {
			isVideo: incoming.isVideo,
			isGroup: !!incoming.groupJid
		})

		// Ingesta inmediata: encola el offer antes que cualquier
		// transport/receipt posterior de esta llamada.
		const ingest = signaling.processIncomingCall(node, engine, incoming.callId)
		let decisionTimer: ReturnType<typeof setTimeout> | null = null
		const decisionPromise = Promise.race([
			Promise.resolve()
				.then(() => handler(incoming))
				.then(decision => normalizeVoipIncomingDecision(decision))
				.catch((err: any) => {
					this._log('[RTC INCOMING HANDLER ERROR]', err?.message || err)
					return normalizeVoipIncomingDecision('ignore')
				}),
			new Promise<ReturnType<typeof normalizeVoipIncomingDecision>>(resolve => {
				decisionTimer = setTimeout(() => {
					this._log('[RTC INCOMING DECISION TIMEOUT]', { waitedMs: Date.now() - session.createdAt })
					resolve(normalizeVoipIncomingDecision('ignore'))
				}, 20000)
				if (typeof decisionTimer.unref === 'function') {
					decisionTimer.unref()
				}
			})
		])
		const [decision] = await Promise.all([
			decisionPromise,
			ingest.catch((err: any) => {
				this._log('[RTC INCOMING INGEST ERROR]', err?.message || err)
				return undefined
			})
		])
		if (decisionTimer) {
			clearTimeout(decisionTimer)
		}

		this._log('[RTC INCOMING OFFER]', {
			action: decision.action,
			isVideo: incoming.isVideo,
			isGroup: !!incoming.groupJid,
			state: call.state,
			ended: session.ended || call._ended,
			hasActiveCall: !!this._activeCall
		})
		if (this._pendingIncoming.get(incoming.callId) !== session) {
			return
		}

		if (session.ended || call._ended || call.state === CallState.Ending || call.state === CallState.ActiveElsewhere) {
			this._pendingIncoming.delete(incoming.callId)
			this._droppedIncomingCalls.set(incoming.callId, Date.now())
			call._forceEnd('remote_end_before_decision')
			return
		}

		if (decision.action === 'ignore' || this._activeCall) {
			this._pendingIncoming.delete(incoming.callId)
			this._droppedIncomingCalls.set(incoming.callId, Date.now())
			signaling.clearIncomingOfferContext?.(incoming.callId)
			try {
				// Limpieza local sin terminate: sigue timbrando en
				// los demás dispositivos del usuario.
				engine.endCall(0, false)
			} catch (err: any) {
				this._log('[RTC INCOMING IGNORE ERROR]', err?.message || err)
			}

			call._forceEnd('ignored')
			return
		}

		if (decision.action === 'reject') {
			this._pendingIncoming.delete(incoming.callId)
			this._droppedIncomingCalls.set(incoming.callId, Date.now())
			signaling.clearIncomingOfferContext?.(incoming.callId)
			try {
				engine.endCall(0, true)
			} catch (err: any) {
				this._log('[RTC INCOMING REJECT ERROR]', err?.message || err)
			}

			call._forceEnd('rejected')
			return
		}

		const opts = decision.opts
		call._audioSource = opts.audioSource ?? 'silence'
		call._audioStartDelayMs = Number(opts.audioStartDelayMs ?? opts.audioDelayMs ?? 1800) || 0
		call._playlist = Array.isArray(opts.playlist) ? opts.playlist.filter(Boolean) : []
		call._endWhenQueueEmpty = opts.endWhenQueueEmpty ?? true
		call._idleGraceMs = Number(opts.idleGraceMs ?? 0) || 0
		call._video = !!(opts.video ?? opts.isVideo)
		call._videoSource = opts.videoSource ?? 'black'
		call._videoPlaylist = Array.isArray(opts.videoPlaylist) ? opts.videoPlaylist.filter(Boolean) : []
		call._setDuration(opts.durationMs ?? 0)

		// El motor descarta en silencio la forma de stanza/peer que no
		// le gusta (sin ReceivedCall ni error). Mientras timbra se
		// reingiere el mismo offer con variantes hasta que una entre;
		// el presupuesto total se reparte entre variantes.
		const readyBudgetMs = this._config.incomingReadyTimeoutMs ?? 9000
		const perVariantMs = Math.max(50, Math.floor(readyBudgetMs / VOIP_INCOMING_OFFER_VARIANTS.length))
		let ready = await this._waitIncomingReady(call, perVariantMs)
		let readyVariant = 1
		for (const variant of VOIP_INCOMING_OFFER_VARIANTS.slice(1)) {
			if (ready || session.ended || call._ended || this._pendingIncoming.get(incoming.callId) !== session) {
				break
			}

			if (typeof signaling.reingestIncomingOffer !== 'function') {
				break
			}

			const sent = await signaling.reingestIncomingOffer(incoming.callId, engine, variant)
			this._log('[RTC INCOMING VARIANT]', { variant, sent, state: call.state })
			if (!sent) {
				break
			}

			ready = await this._waitIncomingReady(call, perVariantMs)
			if (ready) {
				readyVariant = variant
			}
		}

		this._log('[RTC INCOMING READY]', { ready, state: call.state, variant: ready ? readyVariant : null })
		if (this._pendingIncoming.get(incoming.callId) !== session || session.ended || call._ended) {
			this._pendingIncoming.delete(incoming.callId)
			return
		}

		if (!ready) {
			// El motor nunca creó la llamada (sin ReceivedCall): no
			// aceptar ni anunciar "contestada" y liberar el slot para
			// que el siguiente offer pueda entrar.
			this._pendingIncoming.delete(incoming.callId)
			this._droppedIncomingCalls.set(incoming.callId, Date.now())
			signaling.clearIncomingOfferContext?.(incoming.callId)
			try {
				engine.endCall(0, false)
			} catch (err: any) {
				this._log('[RTC INCOMING NOT READY CLEANUP ERROR]', err?.message || err)
			}

			call._forceEnd('incoming_not_ready')
			return
		}

		this._pendingIncoming.delete(incoming.callId)
		this._activeCall = call
		call.once('ended', () => {
			if (this._activeCall === call) {
				this._activeCall = null
				this._cleanupCallResources()
			}
		})
		try {
			const result = engine.acceptCall(decision.isMicEnabled, call._video)
			this._log('[RTC INCOMING ACCEPT RESULT]', { result: result ?? null, ready, state: call.state })
			try {
				decision.onAccepted?.(call)
			} catch (err: any) {
				this._log('[RTC INCOMING ONACCEPTED ERROR]', err?.message || err)
			}
		} catch (err: any) {
			this._log('[RTC INCOMING ACCEPT ERROR]', err?.message || err)
			if (this._activeCall === call) {
				this._activeCall = null
			}

			call._forceEnd('accept_failed')
		}
	}

	private _handleCallEvent(eventType: number, eventData: string): void {
		this._log('[RTC CALL EVENT]', {
			eventType,
			hasData: !!eventData,
			dataLength: eventData?.length || 0
		})
		let parsed: any
		if (eventData) {
			try {
				parsed = JSON.parse(eventData)
			} catch {}
		}

		const info = parsed?.call_info ?? parsed?.callInfo ?? {}
		const eventCallId = parsed?.call_id ?? parsed?.callId ?? info.call_id ?? info.callId
		const pending = eventCallId
			? this._pendingIncoming.get(String(eventCallId))
			: this._pendingIncoming.values().next().value
		const call = this._activeCall ?? pending?.call ?? null
		if (call?.callId && eventCallId && String(eventCallId) !== call.callId) {
			return
		}

		if (eventType === 16 && parsed) {
			const callState = Number(info.call_state ?? info.callState ?? 0)
			this._log('[RTC CALL STATE]', callState)
			if (callState === CallState.AcceptReceived || callState === CallState.Active) {
				this._log('[RTC RELAY STATS]', this._relay?.getStats() ?? null)
			}

			call?._updateState(callState)
			if (callState === CallState.Active && call && this._activeCall === call) {
				this._captureStartRequested = true
				setTimeout(() => {
					if (this._activeCall !== call || call.state !== CallState.Active) {
						return
					}

					try {
						this._startAudioFeeder()
					} catch (err: any) {
						this._log('[RTC AUDIO START ON ACTIVE ERROR]', err?.message || err)
					}
				}, 300)
			}
		} else if (eventType === 156 && parsed) {
			this._relay?.updateRelayList(parsed)
		} else if (eventType === 10 || eventType === 11 || eventType === 38) {
			if (call && call._ending && !call._ended) {
				// Eco local de nuestro endCall, no fin remoto: no
				// cerrar relays ni emitir ended hasta que el
				// terminate salga y llegue su ack (o gracia/timeout).
				call._remoteEndDuringEnding()
			} else {
				if (pending && call === pending.call) {
					pending.ended = true
				}

				call?._forceEnd('remote_end')
			}
		}
	}

	private _handleAudioCaptureInit(config: CaptureConfig): void {
		if (!this._engine) {
			return
		}

		this._captureSampleRate = config.sampleRate || 16000
		this._captureChannels = config.channels || 1
		this._captureFramesPerChunk = config.framesPerChunk || 320
		const chunkSamples = this._captureFramesPerChunk * this._captureChannels
		this._captureChunkBytes = chunkSamples * Float32Array.BYTES_PER_ELEMENT
		this._capturePtr = this._engine.malloc(this._captureChunkBytes)
		if (this._captureStartRequested && this._activeCall?.state === CallState.Active) {
			setTimeout(() => {
				try {
					this._startAudioFeeder()
				} catch {}
			}, 100)
		}
	}

	private _startAudioFeeder(): void {
		this._captureStartRequested = true
		if (this._activeCall?.state !== CallState.Active) {
			this._log('[RTC AUDIO] capture siap, tunggu call active sebelum audio start')
			return
		}

		if (!this._engine || !this._capturePtr) {
			this._log('[RTC AUDIO] capturePtr belum siap, audio feeder batal start')
			return
		}

		if (this._feeder) {
			this._feeder.resume()
			return
		}

		const audioDelayMs = Number(this._activeCall?._audioStartDelayMs ?? 0) || 0
		if (audioDelayMs > 0 && !this._audioStartTimer) {
			const delayedCall = this._activeCall
			this._log('[RTC AUDIO] call active, audio ditunda:', audioDelayMs)
			this._audioStartTimer = setTimeout(() => {
				this._audioStartTimer = null
				if (this._activeCall === delayedCall && delayedCall?.state === CallState.Active) {
					delayedCall._audioStartDelayMs = 0
					this._startAudioFeeder()
				}
			}, audioDelayMs)
			return
		}

		if (this._audioStartTimer) {
			return
		}

		const call = this._activeCall
		const playlist = call?._playlist.length ? [...call._playlist] : [call?._audioSource ?? 'silence']
		this._log('[RTC AUDIO] start feeder:', {
			playlist,
			sampleRate: this._captureSampleRate,
			channels: this._captureChannels,
			framesPerChunk: this._captureFramesPerChunk
		})
		this._feeder = new AudioFeeder(
			this._captureSampleRate,
			this._captureChannels,
			this._captureFramesPerChunk,
			chunk => {
				if (this._engine && this._capturePtr && (!this._engine.isInitialized || this._engine.isInitialized())) {
					this._engine.sendAudioData(chunk, this._capturePtr)
				}
			},
			undefined,
			{
				onTrackStart: track => call?._onTrackStart(track),
				onTrackEnd: track => call?._onTrackEnd(track),
				onIdle: () => call?._onPlaylistIdle(),
				ffmpegPath: this._config.ffmpegPath,
				logger: this._log
			}
		)
		call?._attachFeeder(this._feeder)
		this._feeder.start(playlist)
	}

	private _startVideoFeeder(config: VideoCaptureConfig, useDesktopCapture: boolean): void {
		const call = this._activeCall
		const label = useDesktopCapture ? 'SCREEN' : 'VIDEO'
		const mode = useDesktopCapture ? 'desktop' : 'camera'
		if (!call?._video) {
			this._log(`[RTC ${label}] capture diminta tapi call ini bukan video, diabaikan`)
			return
		}

		if (this._videoFeeder) {
			if (this._videoFeederMode === mode) {
				return
			}

			this._stopVideoFeeder(label)
		}

		this._videoFeederMode = mode
		const width = config?.width ?? 640
		const height = config?.height ?? 480
		const fps = config?.fps ?? 24
		const playlist = call._videoPlaylist?.length ? [...call._videoPlaylist] : [call._videoSource ?? 'black']
		this._log(`[RTC ${label}] start feeder:`, { width, height, fps, playlist })
		this._videoFeeder = new VideoFeeder(
			width,
			height,
			fps,
			(frame, w, h, rate) => {
				if (this._engine && (!this._engine.isInitialized || this._engine.isInitialized())) {
					this._engine.sendVideoFrame(frame, w, h, rate, VIDEO_FORMAT_I420, 1, useDesktopCapture)
				}
			},
			undefined,
			{
				onTrackStart: track => call._onVideoTrackStart(track),
				onTrackEnd: track => call._onVideoTrackEnd(track),
				ffmpegPath: this._config.ffmpegPath
			}
		)
		call._attachVideoFeeder(this._videoFeeder)
		this._videoFeeder.start(playlist)
	}

	private _stopVideoFeeder(label: string, expectedMode: 'camera' | 'desktop' | null = null): void {
		if (expectedMode && this._videoFeederMode !== expectedMode) {
			this._log(`[RTC ${label}] stop capture lama diabaikan`)
			return
		}

		this._log(`[RTC ${label}] stop feeder`)
		try {
			this._videoFeeder?.stop()
		} catch {}

		this._videoFeeder = null
		this._videoFeederMode = null
		try {
			this._engine?.releaseVideoFrameBuffer?.()
		} catch {}
	}

	private _handleVideoCaptureStart(config: VideoCaptureConfig): void {
		this._startVideoFeeder(config, false)
	}

	private _handleVideoCaptureStop(): void {
		this._stopVideoFeeder('VIDEO', 'camera')
	}

	private _handleDesktopCaptureStart(config: VideoCaptureConfig): void {
		this._startVideoFeeder(config, true)
	}

	private _handleDesktopCaptureStop(): void {
		this._stopVideoFeeder('SCREEN', 'desktop')
	}

	private _handleAudioCaptureStart(): void {
		this._captureStartRequested = true
		if (this._activeCall?.state === CallState.Active) {
			this._startAudioFeeder()
		} else {
			this._log('[RTC AUDIO] startCaptureJS diterima sebelum active, audio ditahan dulu')
		}
	}

	private _handleAudioCaptureStop(): void {
		this._captureStartRequested = false
		// No destruir el feeder: si el motor reinicia captura al
		// conectar, recrearlo reiniciaba la pista desde el inicio.
		// El fin de llamada sí lo para (_forceEnd/disconnect).
		this._feeder?.suspend()
		try {
			this._videoFeeder?.stop()
		} catch {}

		this._videoFeeder = null
		if (this._engine && this._capturePtr) {
			try {
				this._engine.free(this._capturePtr)
			} catch {}

			this._capturePtr = 0
		}
	}
}

export interface VoipSessionManagerOptions extends VoipClientOptions {
	/** Llamadas simultáneas en la misma sesión WhatsApp. Defecto 2, tope 4. */
	maxConcurrentCalls?: number
}

/**
 * Pool de motores VoIP aislados sobre el mismo socket: cada slot
 * tiene su motor WASM, relay y feeder, y un router único despacha
 * la señalización por callId al slot dueño. Así una llamada
 * entrante puede contestarse mientras otra saliente sigue activa
 * (una por motor), sin que los handlers CB:call se pisen.
 */
export class VoipSessionManager {
	readonly clients: VoipClient[]
	private _sock: SocketClient
	private _log: (...args: any[]) => void
	private _wsCallHandler: ((node: any) => void) | null = null
	private _wsReceiptHandler: ((node: any) => void) | null = null

	constructor(socket: SocketClient, config: VoipSessionManagerOptions = {}) {
		this._sock = socket
		this._log = typeof config.logger === 'function' ? config.logger : () => {}

		const max = Math.max(1, Math.min(4, Math.round(config.maxConcurrentCalls ?? 2) || 2))
		this.clients = Array.from(
			{ length: max },
			() =>
				new VoipClient({
					...config,
					socket,
					pooled: true,
					pthreadPoolSize: config.pthreadPoolSize ?? Math.max(4, Math.floor(20 / max))
				})
		)
	}

	async connect(): Promise<void> {
		// En serie: cada bridge envuelve keys/listeners del socket y
		// en paralelo se pisaban al inicializar.
		for (const client of this.clients) {
			await client.connect()
		}

		this._bind()
	}

	async attach(socket: SocketClient): Promise<void> {
		this._detach()
		this._sock = socket
		for (const client of this.clients) {
			await client.attach(socket)
		}

		this._bind()
	}

	setIncomingCallHandler(handler: VoipIncomingCallHandler | null): void {
		for (const client of this.clients) {
			client.setIncomingCallHandler(handler)
		}
	}

	get activeCalls(): ActiveCall[] {
		return this.clients
			.map(client => client.activeCall ?? client.pendingIncomingCall)
			.filter((call): call is ActiveCall => !!call)
	}

	private _freeClient(): VoipClient | null {
		return (
			this.clients.find(client => !client.activeCall && !client.pendingIncomingCall && !client._poolReserved) ?? null
		)
	}

	private async _withSlot<T extends ActiveCall>(run: (client: VoipClient) => Promise<T>): Promise<T> {
		const client = this._freeClient()
		if (!client) {
			throw new Error('VOIP_POOL_BUSY: todas las sesiones VoIP están ocupadas')
		}

		client._poolReserved = true
		try {
			const call = await run(client)
			call.once('ended', () => {
				client._poolReserved = false
			})
			return call
		} catch (err) {
			client._poolReserved = false
			throw err
		}
	}

	async call(phoneNumber: string, opts: VoipCallOptions = {}): Promise<ActiveCall> {
		return this._withSlot(client => client.call(phoneNumber, opts))
	}

	/** Llama a varios números a la vez; resultado por destino. */
	async callMany(
		phoneNumbers: string[],
		opts: VoipCallOptions = {}
	): Promise<Array<{ phoneNumber: string; call?: ActiveCall; error?: string }>> {
		return Promise.all(
			phoneNumbers.map(async phoneNumber => {
				try {
					const call = await this.call(phoneNumber, opts)
					return { phoneNumber, call }
				} catch (err: any) {
					return { phoneNumber, error: String(err?.message || err) }
				}
			})
		)
	}

	async callGroup(groupJid: string, opts: VoipGroupCallOptions = {}): Promise<ActiveCall> {
		return this._withSlot(client => client.callGroup(groupJid, opts))
	}

	async joinGroupCall(invite: VoipCallInvite, opts: VoipCallOptions = {}): Promise<ActiveCall> {
		return this._withSlot(client => client.joinGroupCall(invite, opts))
	}

	hangup(index = 0): boolean {
		const call = this.activeCalls[index]
		if (!call) {
			return false
		}

		call.end()
		return true
	}

	disconnect(): void {
		this._detach()
		for (const client of [...this.clients].reverse()) {
			try {
				client.disconnect()
			} catch {}
		}
	}

	private _ownerOf(callId: string): VoipClient | null {
		if (!callId) {
			return null
		}

		return (
			this.clients.find(
				client => client.activeCall?.callId === callId || client.pendingIncomingCall?.callId === callId
			) ?? null
		)
	}

	private _dispatchCall(node: any): void {
		const child = Array.isArray(node?.content) ? node.content[0] : null
		const callId = String(child?.attrs?.['call-id'] ?? child?.attrs?.call_id ?? '')
		const owner = this._ownerOf(callId)
		if (owner) {
			owner._handleCallNode(node)
			return
		}

		const incoming = parseVoipIncomingOffer(node)
		if (incoming) {
			const free = this._freeClient()
			if (!free) {
				this._log('[RTC POOL INCOMING DROPPED BUSY]', { isVideo: incoming.isVideo })
				return
			}

			free._handleCallNode(node)
			return
		}

		const actives = this.clients.filter(client => client.activeCall)
		if (actives.length === 1) {
			actives[0]!._handleCallNode(node)
			return
		}

		this._log('[RTC POOL NODE DROPPED]', { tag: String(child?.tag ?? ''), actives: actives.length })
	}

	private _dispatchReceipt(node: any): void {
		if (!isCallReceiptNode(node)) {
			return
		}

		const child = Array.isArray(node?.content) ? node.content[0] : null
		const callId = String(child?.attrs?.['call-id'] ?? child?.attrs?.call_id ?? '')
		const owner = this._ownerOf(callId)
		if (owner) {
			owner._handleReceiptNode(node)
			return
		}

		const actives = this.clients.filter(client => client.activeCall)
		if (actives.length === 1) {
			actives[0]!._handleReceiptNode(node)
		}
	}

	private _bind(): void {
		if (!this._sock?.ws?.on) {
			return
		}

		this._detach()
		this._wsCallHandler = node => this._dispatchCall(node)
		this._wsReceiptHandler = node => this._dispatchReceipt(node)
		this._sock.ws.on('CB:call', this._wsCallHandler)
		this._sock.ws.on('CB:receipt', this._wsReceiptHandler)
	}

	private _detach(): void {
		const ws = this._sock?.ws
		try {
			if (this._wsCallHandler) {
				ws?.off?.('CB:call', this._wsCallHandler)
			}
		} catch {}

		try {
			if (this._wsReceiptHandler) {
				ws?.off?.('CB:receipt', this._wsReceiptHandler)
			}
		} catch {}

		this._wsCallHandler = null
		this._wsReceiptHandler = null
	}
}

/** Crea un pool VoIP y lo conecta al socket dado. */
export const makeVoipSessionManager = async (
	socket: SocketClient,
	config: VoipSessionManagerOptions = {}
): Promise<VoipSessionManager> => {
	const manager = new VoipSessionManager(socket, config)
	await manager.connect()
	return manager
}

/** Crea un `VoipClient` y lo conecta al socket dado. */
export const makeVoipClient = async (socket: SocketClient, config: VoipClientOptions = {}): Promise<VoipClient> => {
	const client = new VoipClient({ ...config, socket })
	await client.connect()
	return client
}

export default VoipClient
