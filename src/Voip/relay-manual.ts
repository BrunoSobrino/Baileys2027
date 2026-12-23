/**
 * src/Voip/relay-manual.ts
 *
 * Transporte manual UDP + DTLS 1.2 + SCTP hacia el relay de WhatsApp,
 * reimplementado en TypeScript limpio desde las especificaciones públicas
 * (RFC 6347 DTLS 1.2, RFC 5246 TLS 1.2 PRF/AEAD, RFC 4960 SCTP,
 * RFC 6525 RE-CONFIG, RFC 3758 FORWARD-TSN) sin dependencias nuevas y sin
 * `@roamhq/wrtc`. Es el transporte primario de `relay-transport.ts`; wrtc
 * queda como fallback configurable (ver ese archivo).
 *
 * El payload es opaco: los paquetes que genera el motor WASM (incluidos sus
 * STUN Allocate/Ping/Binding internos) viajan tal cual dentro de SCTP DATA
 * (stream 0, PPID 53, unordered), igual que viajaban dentro del DataChannel.
 * Este módulo NO genera STUN propio; un STUN crudo que llegue por UDP fuera
 * de DTLS se entrega al WASM vía `onStunMessage` sin responderlo.
 *
 * Suite única: ECDHE_ECDSA_WITH_AES_128_GCM_SHA256 (0xc02b), curva P-256,
 * signature_algorithms ecdsa_secp256r1_sha256 (0x0403), certificado cliente
 * autofirmado nuevo por conexión (se envía si el relay lo pide; en rol
 * servidor se pide y se exige el del relay). La huella SHA-256 del
 * certificado del relay se verifica contra la constante que pasa
 * `relay-transport.ts`; si no coincide, la conexión falla visible.
 *
 * Rol DTLS: cliente por defecto. Si la señalización activa
 * `enableEdgerayDtlsActiveMode`, el relay actúa como cliente DTLS y este
 * módulo actúa como servidor DTLS (y respondedor SCTP). No se asume cliente
 * en ese caso.
 *
 * Seguridad / higiene:
 * - Se valida el origen UDP (IP y puerto exactos del relay) en cada
 *   datagrama; lo que no coincida se descarta sin responder.
 * - Anti-replay DTLS con ventana deslizante de 64 por época; un registro
 *   solo marca la ventana tras descifrar y autenticar bien.
 * - Todos los parsers hacen bounds checking y devuelven `null` ante
 *   truncamientos o longitudes imposibles: nunca lanzan hacia fuera.
 * - Dedup SCTP por TSN, stream sequence con wrap de 16 bits, aritmética
 *   serial de TSN con wrap de 32 bits.
 * - Sin logs con endpoint, IP, JID, SSRC, hex, token ni callId: solo
 *   estados, conteos y códigos de error enmascarados.
 */

import {
	createCipheriv,
	createDecipheriv,
	createHash,
	createHmac,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
	sign as cryptoSign,
	timingSafeEqual,
	verify as cryptoVerify,
	X509Certificate
} from 'node:crypto'
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'

/** Puerto SCTP local y remoto (datachannel pre-negociado, RFC 8831). */
export const SCTP_PORT = 5000
/** PPID de mensajes WebRTC DataChannel (RFC 8832). */
export const SCTP_PPID_WEBRTC = 53
/** Ventana anunciada en INIT/INIT-ACK. */
export const SCTP_ADVERTISED_RWND = 131072
/** Máximo de DATA sin SACK en vuelo. */
export const SCTP_MAX_UNACKED_DATA = 32
/** Intervalo de HEARTBEAT SCTP. */
export const SCTP_HEARTBEAT_MS = 5000

const DTLS_VERSION_12 = 0xfefd
const DTLS_VERSION_10 = 0xfeff
const RECORD_HEADER_LEN = 13
const HANDSHAKE_HEADER_LEN = 12
const CIPHER_SUITE_ECDHE_ECDSA_AES128_GCM_SHA256 = 0xc02b
const NAMED_CURVE_SECP256R1 = 0x0017
const SIGALG_ECDSA_SECP256R1_SHA256 = 0x0403
const MAX_DATAGRAM_BYTES = 65535
const MAX_HANDSHAKE_MESSAGE_BYTES = 65535
const MAX_BUFFERED_PAYLOAD_BYTES = 256 * 1024
const SCTP_MAX_DATA_PAYLOAD = 1100
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10000
const FLIGHT_RETRANSMIT_INITIAL_MS = 1000
const FLIGHT_RETRANSMIT_MAX_MS = 8000
const SCTP_RTO_INITIAL_MS = 1000
const SCTP_RTO_MAX_MS = 8000
const HEARTBEAT_MAX_MISSED = 12

const RecordType = { ChangeCipherSpec: 20, Alert: 21, Handshake: 22, ApplicationData: 23 } as const
const HandshakeType = {
	ClientHello: 1,
	ServerHello: 2,
	HelloVerifyRequest: 3,
	Certificate: 11,
	ServerKeyExchange: 12,
	CertificateRequest: 13,
	ServerHelloDone: 14,
	CertificateVerify: 15,
	ClientKeyExchange: 16,
	Finished: 20
} as const

const SctpChunkType = {
	Data: 0,
	Init: 1,
	InitAck: 2,
	Sack: 3,
	Heartbeat: 4,
	HeartbeatAck: 5,
	Abort: 6,
	Shutdown: 7,
	ShutdownAck: 8,
	Error: 9,
	CookieEcho: 10,
	CookieAck: 11,
	ShutdownComplete: 14,
	ForwardTsn: 192,
	Reconfig: 130
} as const

/** Estado visible de la conexión manual. */
export type ManualRelayState = 'idle' | 'dtls-handshake' | 'sctp-handshake' | 'open' | 'closed' | 'failed'

/** Error enmascarado: el código es apto para logs, sin datos del endpoint. */
export class ManualRelayError extends Error {
	readonly code: string

	constructor(code: string) {
		super(`manual relay transport failed: ${code}`)
		this.name = 'ManualRelayError'
		this.code = code
	}
}

/**
 * Transporte de datagramas inyectable (pruebas loopback en memoria).
 * Sin él se usa UDP real de `node:dgram`.
 */
export interface ManualDatagramTransport {
	send: (datagram: Buffer, host: string, port: number) => void
	close: () => void
	localPort: () => number | null
	setMessageHandler: (handler: (datagram: Buffer, host: string, port: number) => void) => void
	setErrorHandler?: (handler: () => void) => void
}

export interface ManualRelayOptions {
	/** IP del relay (sin hostname: la lista de relays entrega IPs). */
	host: string
	/** Puerto UDP del relay ya mapeado (3480 para el anunciado 3478). */
	port: number
	/** Rol DTLS: `server` cuando el relay viene en modo activo. */
	role: 'client' | 'server'
	/**
	 * Huella SHA-256 esperada del certificado del relay, formato
	 * `AA:BB:...`. En producción siempre se pasa la constante del relay;
	 * `null` solo para pruebas loopback con certificado efímero.
	 */
	expectedFingerprint?: string | null
	/** Timeout total DTLS+SCTP antes de fallar visible. */
	handshakeTimeoutMs?: number
	/** Payload SCTP entrante (opaco, para el WASM). */
	onMessage: (data: Uint8Array) => void
	/** STUN crudo entrante fuera de DTLS: se entrega sin responder. */
	onStunMessage?: (data: Uint8Array) => void
	/** RTT medido por HEARTBEAT SCTP. */
	onRtt?: (rttMs: number) => void
	/** Paquetes descartados (cola llena, duplicados, inválidos). */
	onDropped?: (count: number) => void
	/** Cambios de estado con código enmascarado opcional. */
	onStateChange?: (state: ManualRelayState, code?: string) => void
	/** Logger enmascarado: solo estados, conteos y códigos. */
	logger?: (...args: unknown[]) => void
	/** Solo pruebas loopback: puerto local fijo (0 = efímero). */
	bindPort?: number
	/** Solo pruebas loopback: aceptar el primer origen DTLS válido como par. */
	acceptFirstPeer?: boolean
	/** Solo pruebas: transporte de datagramas en memoria en vez de UDP. */
	datagramTransport?: ManualDatagramTransport
}

export interface ManualRelayStats {
	sentPackets: number
	receivedPackets: number
	sentBytes: number
	receivedBytes: number
	droppedPackets: number
	open: boolean
}

// ---------------------------------------------------------------------------
// Utilidades binarias con bounds checking (los parsers nunca lanzan)
// ---------------------------------------------------------------------------

const u8 = (buf: Buffer, offset: number): number => buf[offset] ?? 0
const u16 = (buf: Buffer, offset: number): number => (u8(buf, offset) << 8) | u8(buf, offset + 1)
const u24 = (buf: Buffer, offset: number): number =>
	(u8(buf, offset) << 16) | (u8(buf, offset + 1) << 8) | u8(buf, offset + 2)
const u32 = (buf: Buffer, offset: number): number =>
	((u8(buf, offset) << 24) | (u8(buf, offset + 1) << 16) | (u8(buf, offset + 2) << 8) | u8(buf, offset + 3)) >>> 0

const writeU16 = (value: number): Buffer => {
	const buf = Buffer.alloc(2)
	buf.writeUInt16BE(value & 0xffff, 0)
	return buf
}

const writeU24 = (value: number): Buffer => {
	const buf = Buffer.alloc(3)
	buf.writeUIntBE(value & 0xffffff, 0, 3)
	return buf
}

const sha256 = (data: Buffer): Buffer => createHash('sha256').update(data).digest()

const concat = (parts: Buffer[]): Buffer => Buffer.concat(parts)

/** PRF de TLS 1.2 con SHA-256 (RFC 5246 §5). */
export const dtlsPrf = (secret: Buffer, label: string, seed: Buffer, length: number): Buffer => {
	const labelSeed = concat([Buffer.from(label, 'ascii'), seed])
	const out: Buffer[] = []
	let produced = 0
	let a = createHmac('sha256', secret).update(labelSeed).digest()
	while (produced < length) {
		const block = createHmac('sha256', secret)
			.update(concat([a, labelSeed]))
			.digest()
		out.push(block)
		produced += block.length
		a = createHmac('sha256', secret).update(a).digest()
	}

	return concat(out).subarray(0, length)
}

/** Huella SHA-256 de un certificado DER en formato `AA:BB:...`. */
export const sha256Fingerprint = (certDer: Buffer): string =>
	[...sha256(certDer)].map(byte => byte.toString(16).padStart(2, '0').toUpperCase()).join(':')

/** Compara la huella del certificado contra la esperada en tiempo constante. */
export const fingerprintMatches = (certDer: Buffer, expected: string): boolean => {
	const expectedBytes = Buffer.from(expected.replace(/:/g, ''), 'hex')
	if (expectedBytes.length !== 32) {
		return false
	}

	return timingSafeEqual(sha256(certDer), expectedBytes)
}

/**
 * Ventana anti-replay deslizante DTLS (RFC 6347 §4.1.2.6): acepta
 * secuencias fuera de orden dentro de la ventana y rechaza duplicados y
 * secuencias demasiado viejas. `check` no marca; `commit` marca tras
 * autenticar el registro.
 */
export class ReplayWindow {
	private _highest = -1
	private _bitmap = 0n
	private readonly _size: number

	constructor(size = 64) {
		this._size = size
	}

	check(seq: number): boolean {
		if (!Number.isSafeInteger(seq) || seq < 0) {
			return false
		}

		if (seq > this._highest) {
			return true
		}

		const diff = this._highest - seq
		if (diff >= this._size) {
			return false
		}

		return ((this._bitmap >> BigInt(diff)) & 1n) === 0n
	}

	commit(seq: number): void {
		if (seq > this._highest) {
			const shift = seq - this._highest
			this._bitmap =
				shift >= this._size ? 1n : ((this._bitmap << BigInt(shift)) | 1n) & ((1n << BigInt(this._size)) - 1n)
			this._highest = seq
			return
		}

		const diff = this._highest - seq
		if (diff < this._size) {
			this._bitmap |= 1n << BigInt(diff)
		}
	}

	accept(seq: number): boolean {
		if (!this.check(seq)) {
			return false
		}

		this.commit(seq)
		return true
	}
}

// ---------------------------------------------------------------------------
// Capa de registro DTLS 1.2 + AEAD AES-128-GCM (RFC 5288 / 6347)
// ---------------------------------------------------------------------------

export interface DtlsRecord {
	type: number
	version: number
	epoch: number
	seq: number
	fragment: Buffer
}

/** Serializa un registro DTLS en claro (época 0) o ya protegido. */
export const encodeDtlsRecord = (type: number, epoch: number, seq: number, fragment: Buffer): Buffer => {
	const header = Buffer.alloc(RECORD_HEADER_LEN)
	header[0] = type & 0xff
	header.writeUInt16BE(DTLS_VERSION_12, 1)
	header.writeUInt16BE(epoch & 0xffff, 3)
	header.writeUIntBE(seq, 5, 6)
	header.writeUInt16BE(fragment.length, 11)
	return concat([header, fragment])
}

/**
 * Parsea todos los registros de un datagrama. Devuelve `null` ante
 * cualquier truncamiento o longitud imposible; nunca lanza.
 */
export const parseDtlsRecords = (datagram: Buffer): DtlsRecord[] | null => {
	if (datagram.length === 0 || datagram.length > MAX_DATAGRAM_BYTES) {
		return null
	}

	const records: DtlsRecord[] = []
	let offset = 0
	while (offset < datagram.length) {
		if (datagram.length - offset < RECORD_HEADER_LEN) {
			return null
		}

		const type = u8(datagram, offset)
		const version = u16(datagram, offset + 1)
		if (type < 20 || type > 23 || (version !== DTLS_VERSION_12 && version !== DTLS_VERSION_10)) {
			return null
		}

		const epoch = u16(datagram, offset + 3)
		const seq = datagram.readUIntBE(offset + 5, 6)
		const length = u16(datagram, offset + 11)
		if (offset + RECORD_HEADER_LEN + length > datagram.length) {
			return null
		}

		records.push({
			type,
			version,
			epoch,
			seq,
			fragment: datagram.subarray(offset + RECORD_HEADER_LEN, offset + RECORD_HEADER_LEN + length)
		})
		offset += RECORD_HEADER_LEN + length
	}

	return records
}

const aeadNonce = (iv: Buffer, epoch: number, seq: number): Buffer => {
	const explicit = Buffer.alloc(8)
	explicit.writeUInt16BE(epoch & 0xffff, 0)
	explicit.writeUIntBE(seq, 2, 6)
	const nonce = Buffer.alloc(12)
	iv.copy(nonce, 0, 0, 4)
	for (let i = 0; i < 8; i++) {
		nonce[4 + i] = u8(explicit, i)
	}

	return nonce
}

const aeadAdditionalData = (epoch: number, seq: number, type: number, plaintextLength: number): Buffer => {
	const aad = Buffer.alloc(13)
	aad.writeUInt16BE(epoch & 0xffff, 0)
	aad.writeUIntBE(seq, 2, 6)
	aad[8] = type & 0xff
	aad.writeUInt16BE(DTLS_VERSION_12, 9)
	aad.writeUInt16BE(plaintextLength, 11)
	return aad
}

/** Cifra un fragmento con AES-128-GCM; el nonce explícito va antepuesto. */
export const dtlsAeadEncrypt = (
	key: Buffer,
	iv: Buffer,
	epoch: number,
	seq: number,
	type: number,
	plaintext: Buffer
): Buffer => {
	const cipher = createCipheriv('aes-128-gcm', key, aeadNonce(iv, epoch, seq))
	cipher.setAAD(aeadAdditionalData(epoch, seq, type, plaintext.length))
	const ciphertext = concat([cipher.update(plaintext), cipher.final()])
	const explicit = Buffer.alloc(8)
	explicit.writeUInt16BE(epoch & 0xffff, 0)
	explicit.writeUIntBE(seq, 2, 6)
	return concat([explicit, ciphertext, cipher.getAuthTag()])
}

/**
 * Descifra un fragmento AEAD; `null` si la autenticación falla.
 *
 * El nonce se arma con el nonce explícito transmitido en el fragmento
 * (RFC 5288 §3), no reconstruido desde epoch||seq del header: el relay
 * no usa epoch||seq como nonce explícito, y exigir esa igualdad
 * rechazaba su Finished cifrado sin descifrar (en vivo 2026-12-21:
 * CCS recibido, decryptFailed 1, finishedIn 0, pese a que el relay sí
 * aceptó nuestro Finished con las mismas claves de escritura). El AAD
 * sí usa epoch/seq del header, y el anti-replay va por header seq.
 */
export const dtlsAeadDecrypt = (
	key: Buffer,
	iv: Buffer,
	epoch: number,
	seq: number,
	type: number,
	fragment: Buffer
): Buffer | null => {
	// nonce explícito (8) + tag (16) como mínimo
	if (fragment.length < 24) {
		return null
	}

	const explicit = fragment.subarray(0, 8)
	const ciphertext = fragment.subarray(8, fragment.length - 16)
	const tag = fragment.subarray(fragment.length - 16)
	try {
		const decipher = createDecipheriv('aes-128-gcm', key, concat([iv.subarray(0, 4), explicit]))
		decipher.setAAD(aeadAdditionalData(epoch, seq, type, ciphertext.length))
		decipher.setAuthTag(tag)
		return concat([decipher.update(ciphertext), decipher.final()])
	} catch {
		return null
	}
}

// ---------------------------------------------------------------------------
// Certificado autofirmado ECDSA P-256 (ASN.1 DER mínimo, sin dependencias)
// ---------------------------------------------------------------------------

const derLength = (length: number): Buffer => {
	if (length < 0x80) {
		return Buffer.from([length])
	}

	const bytes: number[] = []
	let rest = length
	while (rest > 0) {
		bytes.unshift(rest & 0xff)
		rest >>= 8
	}

	return Buffer.from([0x80 | bytes.length, ...bytes])
}

const derTlv = (tag: number, content: Buffer): Buffer =>
	concat([Buffer.from([tag]), derLength(content.length), content])
const derSequence = (parts: Buffer[]): Buffer => derTlv(0x30, concat(parts))
const derSet = (parts: Buffer[]): Buffer => derTlv(0x31, concat(parts))

const derOid = (oid: string): Buffer => {
	const arcs = oid.split('.').map(part => Number(part))
	const first = (arcs[0] ?? 0) * 40 + (arcs[1] ?? 0)
	const bytes = [first]
	for (const arc of arcs.slice(2)) {
		const encoded = [arc & 0x7f]
		let rest = arc >> 7
		while (rest > 0) {
			encoded.unshift((rest & 0x7f) | 0x80)
			rest >>= 7
		}

		bytes.push(...encoded)
	}

	return derTlv(0x06, Buffer.from(bytes))
}

const derInteger = (value: Buffer): Buffer => {
	let bytes = value
	while (bytes.length > 1 && u8(bytes, 0) === 0 && (u8(bytes, 1) & 0x80) === 0) {
		bytes = bytes.subarray(1)
	}

	if ((u8(bytes, 0) & 0x80) !== 0) {
		bytes = concat([Buffer.from([0]), bytes])
	}

	return derTlv(0x02, bytes)
}

const derUtf8 = (value: string): Buffer => derTlv(0x0c, Buffer.from(value, 'utf8'))

const derUtcTime = (date: Date): Buffer => {
	const pad = (n: number): string => String(n).padStart(2, '0')
	const text =
		`${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
		`${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
	return derTlv(0x17, Buffer.from(text, 'ascii'))
}

const derBitString = (content: Buffer, unusedBits = 0): Buffer =>
	derTlv(0x03, concat([Buffer.from([unusedBits]), content]))

export interface SelfSignedCertificate {
	certDer: Buffer
	privateKey: KeyObject
	publicKey: KeyObject
}

/**
 * Genera un par ECDSA P-256 y su certificado autofirmado v3 nuevo.
 * Se crea uno por conexión, como hace un cliente WebRTC.
 */
export const createSelfSignedCertificate = (): SelfSignedCertificate => {
	const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
	const signatureAlgorithm = derSequence([derOid('1.2.840.10045.4.3.2')]) // ecdsa-with-SHA256
	const name = derSequence([derSet([derSequence([derOid('2.5.4.3'), derUtf8('Baileys2027 Relay')])])])
	const now = Date.now()
	const validity = derSequence([
		derUtcTime(new Date(now - 24 * 60 * 60 * 1000)),
		derUtcTime(new Date(now + 365 * 24 * 60 * 60 * 1000))
	])
	const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
	const extensions = derTlv(
		0xa3,
		derSequence([
			// basicConstraints crítico, CA:FALSE (secuencia vacía)
			derSequence([derOid('2.5.29.19'), derTlv(0x01, Buffer.from([0xff])), derTlv(0x04, derSequence([]))]),
			// keyUsage crítico: digitalSignature
			derSequence([
				derOid('2.5.29.15'),
				derTlv(0x01, Buffer.from([0xff])),
				derTlv(0x04, derBitString(Buffer.from([0x80]), 7))
			]),
			// extKeyUsage: serverAuth + clientAuth
			derSequence([
				derOid('2.5.29.37'),
				derTlv(0x04, derSequence([derOid('1.3.6.1.5.5.7.3.1'), derOid('1.3.6.1.5.5.7.3.2')]))
			])
		])
	)
	const serial = randomBytes(16)
	serial[0] = (serial[0] ?? 0) & 0x7f
	if (serial.every((byte: number) => byte === 0)) {
		serial[15] = 1
	}

	const tbs = derSequence([
		derTlv(0xa0, derTlv(0x02, Buffer.from([2]))), // versión v3
		derInteger(serial),
		signatureAlgorithm,
		name,
		validity,
		name,
		spki,
		extensions
	])
	const signature = cryptoSign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' })
	const certDer = derSequence([tbs, signatureAlgorithm, derBitString(signature)])
	return { certDer, privateKey, publicKey }
}

// ---------------------------------------------------------------------------
// Mensajes de handshake DTLS (cabecera de 12 bytes, RFC 6347 §4.2.2)
// ---------------------------------------------------------------------------

export interface DtlsHandshakeMessage {
	type: number
	seq: number
	fragmentOffset: number
	fragmentLength: number
	totalLength: number
	body: Buffer
	/** Mensaje normalizado (fragmento completo) para el transcript hash. */
	normalized: Buffer
}

/** Construye un mensaje de handshake completo (sin fragmentar). */
export const buildHandshakeMessage = (type: number, seq: number, body: Buffer): Buffer => {
	const header = Buffer.alloc(HANDSHAKE_HEADER_LEN)
	header[0] = type & 0xff
	header.writeUIntBE(body.length, 1, 3)
	header.writeUInt16BE(seq & 0xffff, 4)
	header.writeUIntBE(0, 6, 3)
	header.writeUIntBE(body.length, 9, 3)
	return concat([header, body])
}

/**
 * Parsea los mensajes de handshake de un fragmento de registro.
 * `null` ante truncamiento o longitudes imposibles; nunca lanza.
 */
export const parseHandshakeMessages = (fragment: Buffer): DtlsHandshakeMessage[] | null => {
	const messages: DtlsHandshakeMessage[] = []
	let offset = 0
	while (offset < fragment.length) {
		if (fragment.length - offset < HANDSHAKE_HEADER_LEN) {
			return null
		}

		const type = u8(fragment, offset)
		const totalLength = u24(fragment, offset + 1)
		const seq = u16(fragment, offset + 4)
		const fragmentOffset = u24(fragment, offset + 6)
		const fragmentLength = u24(fragment, offset + 9)
		if (
			totalLength > MAX_HANDSHAKE_MESSAGE_BYTES ||
			fragmentOffset > totalLength ||
			fragmentLength > totalLength - fragmentOffset ||
			offset + HANDSHAKE_HEADER_LEN + fragmentLength > fragment.length
		) {
			return null
		}

		const body = fragment.subarray(offset + HANDSHAKE_HEADER_LEN, offset + HANDSHAKE_HEADER_LEN + fragmentLength)
		messages.push({
			type,
			seq,
			fragmentOffset,
			fragmentLength,
			totalLength,
			body: Buffer.from(body),
			normalized: buildHandshakeMessage(type, seq, Buffer.from(body))
		})
		offset += HANDSHAKE_HEADER_LEN + fragmentLength
	}

	return messages
}

interface TlsExtension {
	type: number
	data: Buffer
}

const parseExtensions = (buf: Buffer, offset: number): TlsExtension[] | null => {
	if (offset === buf.length) {
		return []
	}

	if (buf.length - offset < 2) {
		return null
	}

	const total = u16(buf, offset)
	if (offset + 2 + total > buf.length) {
		return null
	}

	const extensions: TlsExtension[] = []
	let cursor = offset + 2
	const end = cursor + total
	while (cursor < end) {
		if (end - cursor < 4) {
			return null
		}

		const type = u16(buf, cursor)
		const length = u16(buf, cursor + 2)
		if (cursor + 4 + length > end) {
			return null
		}

		extensions.push({ type, data: buf.subarray(cursor + 4, cursor + 4 + length) })
		cursor += 4 + length
	}

	return cursor === end ? extensions : null
}

const buildExtension = (type: number, data: Buffer): Buffer => concat([writeU16(type), writeU16(data.length), data])

const buildExtensions = (extensions: TlsExtension[]): Buffer => {
	const body = concat(extensions.map(ext => buildExtension(ext.type, ext.data)))
	return concat([writeU16(body.length), body])
}

/** Punto EC sin comprimir de una clave pública P-256. */
const ecPublicPoint = (publicKey: KeyObject): Buffer => {
	const jwk = publicKey.export({ format: 'jwk' }) as { x?: string; y?: string }
	const x = Buffer.from(jwk.x ?? '', 'base64url')
	const y = Buffer.from(jwk.y ?? '', 'base64url')
	return concat([Buffer.from([0x04]), x, y])
}

const P256_P = BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff')
const P256_B = BigInt('0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b')

/** Valida que el punto esté en la curva P-256 y lo importa como clave. */
const importEcPoint = (point: Buffer): KeyObject | null => {
	if (point.length !== 65 || u8(point, 0) !== 0x04) {
		return null
	}

	const xBytes = point.subarray(1, 33)
	const yBytes = point.subarray(33, 65)
	const x = BigInt(`0x${xBytes.toString('hex')}`)
	const y = BigInt(`0x${yBytes.toString('hex')}`)
	if (x >= P256_P || y >= P256_P) {
		return null
	}

	const left = (y * y) % P256_P
	const right = (x * x * x - 3n * x + P256_B) % P256_P
	if ((left - right + P256_P) % P256_P !== 0n) {
		return null
	}

	try {
		return createPublicKey({
			key: {
				kty: 'EC',
				crv: 'P-256',
				x: xBytes.toString('base64url'),
				y: yBytes.toString('base64url')
			},
			format: 'jwk'
		})
	} catch {
		return null
	}
}

/** Clave pública ECDSA P-256 de un certificado DER, o `null` si no aplica. */
const certEcdsaPublicKey = (certDer: Buffer): KeyObject | null => {
	try {
		const cert = new X509Certificate(certDer)
		const key = cert.publicKey
		if (key.asymmetricKeyType !== 'ec') {
			return null
		}

		const curve = key.asymmetricKeyDetails?.namedCurve
		if (curve !== 'prime256v1' && curve !== 'P-256') {
			return null
		}

		return key
	} catch {
		return null
	}
}

// ---------------------------------------------------------------------------
// SCTP (RFC 4960): checksum CRC32C, paquetes y chunks con bounds checking
// ---------------------------------------------------------------------------

const CRC32C_TABLE = ((): Uint32Array => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let crc = i
		for (let bit = 0; bit < 8; bit++) {
			crc = (crc & 1) !== 0 ? 0x82f63b78 ^ (crc >>> 1) : crc >>> 1
		}

		table[i] = crc >>> 0
	}

	return table
})()

/** CRC-32C (Castagnoli) usado por SCTP. */
export const crc32c = (data: Buffer): number => {
	let crc = 0xffffffff
	for (const byte of data) {
		crc = (CRC32C_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
	}

	return (crc ^ 0xffffffff) >>> 0
}

export interface SctpChunk {
	type: number
	flags: number
	body: Buffer
}

export interface SctpPacket {
	srcPort: number
	dstPort: number
	vtag: number
	chunks: SctpChunk[]
}

/** Serializa un paquete SCTP con checksum CRC32C (little-endian, RFC 4960). */
export const buildSctpPacket = (srcPort: number, dstPort: number, vtag: number, chunks: SctpChunk[]): Buffer => {
	const parts: Buffer[] = []
	const header = Buffer.alloc(12)
	header.writeUInt16BE(srcPort & 0xffff, 0)
	header.writeUInt16BE(dstPort & 0xffff, 2)
	header.writeUInt32BE(vtag >>> 0, 4)
	parts.push(header)
	for (const chunk of chunks) {
		const chunkHeader = Buffer.alloc(4)
		chunkHeader[0] = chunk.type & 0xff
		chunkHeader[1] = chunk.flags & 0xff
		chunkHeader.writeUInt16BE(4 + chunk.body.length, 2)
		parts.push(chunkHeader, chunk.body)
		const padding = (4 - ((4 + chunk.body.length) % 4)) % 4
		if (padding > 0) {
			parts.push(Buffer.alloc(padding))
		}
	}

	const packet = concat(parts)
	packet.writeUInt32LE(crc32c(packet), 8)
	return packet
}

/**
 * Parsea y verifica un paquete SCTP (checksum incluido).
 * `null` ante truncamiento, checksum inválido o longitudes imposibles.
 */
export const parseSctpPacket = (packet: Buffer): SctpPacket | null => {
	if (packet.length < 12 || packet.length > MAX_DATAGRAM_BYTES) {
		return null
	}

	const storedChecksum = packet.readUInt32LE(8)
	const zeroed = Buffer.from(packet)
	zeroed.writeUInt32LE(0, 8)
	if (crc32c(zeroed) !== storedChecksum) {
		return null
	}

	const chunks: SctpChunk[] = []
	let offset = 12
	while (offset < packet.length) {
		if (packet.length - offset < 4) {
			return null
		}

		const type = u8(packet, offset)
		const flags = u8(packet, offset + 1)
		const length = u16(packet, offset + 2)
		if (length < 4 || offset + length > packet.length) {
			return null
		}

		chunks.push({ type, flags, body: packet.subarray(offset + 4, offset + length) })
		offset += length + ((4 - (length % 4)) % 4)
		if (offset > packet.length) {
			// Padding final ausente: se tolera solo si el chunk cerró exacto.
			if (offset - packet.length < 4 && chunks.length > 0) {
				offset = packet.length
			} else {
				return null
			}
		}
	}

	if (chunks.length === 0) {
		return null
	}

	return { srcPort: u16(packet, 0), dstPort: u16(packet, 2), vtag: u32(packet, 4), chunks }
}

interface SctpParameter {
	type: number
	value: Buffer
}

const buildSctpParameter = (type: number, value: Buffer): Buffer => {
	const header = Buffer.alloc(4)
	header.writeUInt16BE(type & 0xffff, 0)
	header.writeUInt16BE(4 + value.length, 2)
	const padding = (4 - ((4 + value.length) % 4)) % 4
	return concat([header, value, Buffer.alloc(padding)])
}

const parseSctpParameters = (buf: Buffer, offset: number): SctpParameter[] | null => {
	const params: SctpParameter[] = []
	let cursor = offset
	while (cursor < buf.length) {
		if (buf.length - cursor < 4) {
			return null
		}

		const type = u16(buf, cursor)
		const length = u16(buf, cursor + 2)
		if (length < 4 || cursor + length > buf.length) {
			return null
		}

		params.push({ type, value: buf.subarray(cursor + 4, cursor + length) })
		cursor += length + ((4 - (length % 4)) % 4)
		if (cursor > buf.length) {
			cursor = buf.length
		}
	}

	return params
}

/** Diferencia serial de TSN (RFC 1982) con wrap de 32 bits. */
export const tsnDiff = (a: number, b: number): number => {
	const diff = ((a >>> 0) - (b >>> 0)) >>> 0
	return diff >= 0x80000000 ? diff - 0x100000000 : diff
}

/** Siguiente stream sequence number con wrap de 16 bits. */
export const nextStreamSequence = (ssn: number): number => (ssn + 1) & 0xffff

// ---------------------------------------------------------------------------
// Conexión manual completa: UDP + DTLS 1.2 + SCTP
// ---------------------------------------------------------------------------

interface BufferedPayload {
	data: Buffer
}

interface UnackedData {
	tsn: number
	ssn: number
	flags: number
	payload: Buffer
	sentAt: number
	retransmitted: boolean
}

interface InboundFragments {
	parts: Map<number, Buffer>
	beginTsn: number | null
	endTsn: number | null
}

const normalizeHost = (host: string): string => host.replace(/^\[|\]$/g, '').toLowerCase()

const isStunDatagram = (datagram: Buffer): boolean =>
	datagram.length >= 20 &&
	(u8(datagram, 0) & 0xc0) === 0 &&
	u32(datagram, 4) === 0x2112a442 &&
	u16(datagram, 2) + 20 <= datagram.length

/**
 * Una asociación UDP+DTLS+SCTP contra un relay. `connect()` resuelve
 * cuando SCTP queda establecido; los payloads enviados antes se
 * bufferizan (tope 256 KB, se descarta lo más viejo).
 */
export class ManualRelayConnection {
	private readonly _options: ManualRelayOptions
	private _state: ManualRelayState = 'idle'
	private _socket: Socket | null = null
	private _peerHost: string
	private _peerPort: number
	private _peerLocked: boolean
	private _connectResolve: (() => void) | null = null
	private _connectReject: ((err: Error) => void) | null = null
	private _handshakeTimer: ReturnType<typeof setTimeout> | null = null
	private _flightTimer: ReturnType<typeof setTimeout> | null = null
	private _flightBackoffMs = FLIGHT_RETRANSMIT_INITIAL_MS
	private _lastFlight: Buffer[] = []
	private _lastFlightResendAt = 0
	private _heartbeatTimer: ReturnType<typeof setInterval> | null = null
	private _rtoTimer: ReturnType<typeof setTimeout> | null = null
	private _sctpRetransmitTimer: ReturnType<typeof setTimeout> | null = null
	private _payloadQueue: BufferedPayload[] = []
	private _payloadQueueBytes = 0
	private _stats = { sentPackets: 0, receivedPackets: 0, sentBytes: 0, receivedBytes: 0, droppedPackets: 0 }

	// DTLS
	private _localCert: SelfSignedCertificate | null = null
	private _ecdhePrivate: KeyObject | null = null
	private _ecdhePoint: Buffer | null = null
	private _clientRandom: Buffer | null = null
	private _serverRandom: Buffer | null = null
	private _cookie: Buffer | null = null
	private _pendingClientHello: Buffer | null = null
	private _transcript: Buffer[] = []
	private _handshakeSeqOut = 0
	private _processedHandshakeSeqs = new Set<number>()
	private _handshakeFragments = new Map<
		number,
		{ type: number; total: number; parts: Map<number, Buffer>; received: number }
	>()
	private _peerCertDer: Buffer | null = null
	private _peerPublicKey: KeyObject | null = null
	private _peerFingerprint: string | null = null
	private _peerEcdhePoint: Buffer | null = null
	private _certRequested = false
	private _peerCertificateVerified = false
	private _extendedMasterSecret = false
	private _masterSecret: Buffer | null = null
	private _writeKey: Buffer | null = null
	private _writeIv: Buffer | null = null
	private _readKey: Buffer | null = null
	private _readIv: Buffer | null = null
	private _sendSeqEpoch0 = 0
	private _sendSeqEpoch1 = 0
	private _replayWindow = new ReplayWindow(64)
	private _receivedChangeCipherSpec = false
	private _dtlsEstablished = false
	private _clientFlightSent = false
	private _serverFlightSent = false
	private _pendingFinished: DtlsHandshakeMessage | null = null
	// Conteos de diagnóstico del handshake (sin IPs/JIDs/tokens): se
	// loguean al fallar para distinguir silencio del relay, origen
	// distinto, CCS/Finished que no llega o que no descifra.
	private _diag = {
		datagramsIn: 0,
		wrongSource: 0,
		stunIn: 0,
		unparseable: 0,
		recordsEpoch0: 0,
		recordsEpoch1: 0,
		handshakeIn: 0,
		ccsIn: 0,
		alertIn: 0,
		appDataIn: 0,
		epoch1NoKey: 0,
		replayDropped: 0,
		decryptFailed: 0,
		decryptOk: 0,
		explicitNonceDiffers: 0,
		finishedIn: 0,
		duplicateHandshake: 0,
		flightRetransmits: 0
	}

	// SCTP
	private _sctpState: 'idle' | 'cookie-wait' | 'cookie-echoed' | 'await-cookie-echo' | 'established' = 'idle'
	private _localVtag = 0
	private _peerVtag = 0
	private _localInitialTsn = 0
	private _peerInitialTsn = 0
	private _nextTsn = 0
	private _nextSsn = 0
	private _peerCumAck = 0
	private _recvCumTsn = 0
	private _recvAboveCum = new Set<number>()
	private _dupTsns: number[] = []
	private _unacked = new Map<number, UnackedData>()
	private _sendQueue: Buffer[] = []
	private _inboundFragments = new Map<number, InboundFragments>()
	private _cookieSecret = randomBytes(32)
	private _pendingCookie: Buffer | null = null
	private _sctpBackoffMs = FLIGHT_RETRANSMIT_INITIAL_MS
	private _rtoMs = SCTP_RTO_INITIAL_MS
	private _heartbeatSeq = 0
	private _heartbeatsMissed = 0
	private _lastInboundAt = 0

	constructor(options: ManualRelayOptions) {
		this._options = options
		this._peerHost = normalizeHost(options.host)
		this._peerPort = options.port
		this._peerLocked = options.acceptFirstPeer !== true
	}

	get state(): ManualRelayState {
		return this._state
	}

	/** Huella del certificado del par, si ya se recibió (sin loguearla). */
	get peerFingerprint(): string | null {
		return this._peerFingerprint
	}

	/** Puerto UDP local tras `connect()` (útil en pruebas loopback). */
	localPort(): number | null {
		if (this._options.datagramTransport) {
			return this._options.datagramTransport.localPort()
		}

		try {
			return this._socket?.address().port ?? null
		} catch {
			return null
		}
	}

	getStats(): ManualRelayStats {
		return { ...this._stats, open: this._state === 'open' }
	}

	async connect(): Promise<void> {
		if (this._state !== 'idle') {
			throw new ManualRelayError('already-started')
		}

		this._setState('dtls-handshake')
		const timeoutMs = Math.min(60000, Math.max(1000, this._options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS))
		const connected = new Promise<void>((resolve, reject) => {
			this._connectResolve = resolve
			this._connectReject = reject
		})
		// Sin unref: el timeout debe disparar aunque el socket sea lo único vivo.
		this._handshakeTimer = setTimeout(() => this._fail('handshake-timeout'), timeoutMs)
		try {
			await this._openSocket()
		} catch {
			this._fail('udp-bind-failed')
		}

		if (this.state === 'dtls-handshake') {
			if (this._options.role === 'client') {
				this._sendClientHello()
			} else {
				// Rol servidor: un datagrama vacío abre el pinhole NAT para
				// que el ClientHello del relay pueda llegar. No es STUN y no
				// lleva payload; el relay lo ignora.
				this._sendDatagram(Buffer.alloc(0), true)
			}
		}

		return connected
	}

	/**
	 * Envía un payload opaco del WASM. Antes de abrir se bufferiza;
	 * devuelve `false` si se descartó (cola llena o conexión cerrada).
	 */
	send(data: Uint8Array): boolean {
		if (this._state === 'closed' || this._state === 'failed') {
			this._drop(1)
			return false
		}

		const payload = Buffer.from(data)
		if (payload.length > MAX_BUFFERED_PAYLOAD_BYTES) {
			this._drop(1)
			return false
		}

		if (this._state === 'open') {
			this._sendQueue.push(payload)
			this._pumpSendQueue()
			return true
		}

		while (this._payloadQueueBytes + payload.length > MAX_BUFFERED_PAYLOAD_BYTES && this._payloadQueue.length > 0) {
			const dropped = this._payloadQueue.shift()
			if (dropped) {
				this._payloadQueueBytes -= dropped.data.length
				this._drop(1)
			}
		}

		this._payloadQueue.push({ data: payload })
		this._payloadQueueBytes += payload.length
		return true
	}

	close(): void {
		if (this._state === 'closed') {
			return
		}

		const wasConnecting = this._connectReject !== null
		this._cleanup()
		this._setState('closed')
		if (wasConnecting) {
			this._connectReject?.(new ManualRelayError('closed'))
			this._connectResolve = null
			this._connectReject = null
		}
	}

	private _setState(state: ManualRelayState, code?: string): void {
		this._state = state
		this._options.onStateChange?.(state, code)
	}

	private _log(...args: unknown[]): void {
		this._options.logger?.(...args)
	}

	private _drop(count: number): void {
		this._stats.droppedPackets += count
		this._options.onDropped?.(count)
	}

	private _fail(code: string): void {
		if (this._state === 'failed' || this._state === 'closed') {
			return
		}

		this._cleanup()
		this._log('[MANUAL RELAY FAILED]', { code })
		this._log('[MANUAL RELAY DIAG]', {
			code,
			role: this._options.role,
			stage: this._dtlsEstablished
				? 'dtls-open'
				: this._clientFlightSent
					? 'client-flight-sent'
					: this._serverRandom
						? 'server-hello'
						: this._cookie
							? 'hello-verify'
							: 'client-hello',
			...this._diag
		})
		this._setState('failed', code)
		this._connectReject?.(new ManualRelayError(code))
		this._connectResolve = null
		this._connectReject = null
	}

	private _cleanup(): void {
		if (this._handshakeTimer) {
			clearTimeout(this._handshakeTimer)
			this._handshakeTimer = null
		}

		if (this._flightTimer) {
			clearTimeout(this._flightTimer)
			this._flightTimer = null
		}

		if (this._heartbeatTimer) {
			clearInterval(this._heartbeatTimer)
			this._heartbeatTimer = null
		}

		if (this._rtoTimer) {
			clearTimeout(this._rtoTimer)
			this._rtoTimer = null
		}

		if (this._sctpRetransmitTimer) {
			clearTimeout(this._sctpRetransmitTimer)
			this._sctpRetransmitTimer = null
		}

		try {
			this._socket?.close()
		} catch {}

		this._socket = null
		try {
			this._options.datagramTransport?.close()
		} catch {}

		this._payloadQueue = []
		this._payloadQueueBytes = 0
		this._sendQueue = []
		this._unacked.clear()
		this._lastFlight = []
	}

	private _openSocket(): Promise<void> {
		const transport = this._options.datagramTransport
		if (transport) {
			transport.setMessageHandler((datagram, host, port) => {
				try {
					this._handleDatagram(datagram, { address: host, port } as RemoteInfo)
				} catch {
					this._drop(1)
				}
			})
			transport.setErrorHandler?.(() => {
				if (this._state === 'dtls-handshake' || this._state === 'sctp-handshake') {
					this._fail('udp-error')
				}
			})
			return Promise.resolve()
		}

		return new Promise((resolve, reject) => {
			const isV6 = this._peerHost.includes(':')
			const socket = createSocket(isV6 ? 'udp6' : 'udp4')
			this._socket = socket
			socket.on('message', (datagram: Buffer, rinfo: RemoteInfo) => {
				try {
					this._handleDatagram(datagram, rinfo)
				} catch {
					// Un datagrama hostil nunca debe tumbar el proceso.
					this._drop(1)
				}
			})
			socket.on('error', () => {
				if (this._state === 'dtls-handshake' || this._state === 'sctp-handshake') {
					this._fail('udp-error')
				}
			})
			socket.bind(this._options.bindPort ?? 0, isV6 ? '::' : '0.0.0.0', () => resolve())
			socket.once('error', reject)
		})
	}

	private _sendDatagram(datagram: Buffer, ignoreError = false): void {
		if (this._state === 'closed' || this._state === 'failed') {
			return
		}

		const transport = this._options.datagramTransport
		if (transport) {
			try {
				transport.send(datagram, this._peerHost, this._peerPort)
			} catch {
				if (!ignoreError && (this._state === 'dtls-handshake' || this._state === 'sctp-handshake')) {
					this._fail('udp-send-failed')
				}
			}

			return
		}

		if (!this._socket) {
			return
		}

		try {
			this._socket.send(datagram, this._peerPort, this._peerHost, (err: Error | null) => {
				if (err && !ignoreError && (this._state === 'dtls-handshake' || this._state === 'sctp-handshake')) {
					this._fail('udp-send-failed')
				}
			})
		} catch {
			if (!ignoreError && (this._state === 'dtls-handshake' || this._state === 'sctp-handshake')) {
				this._fail('udp-send-failed')
			}
		}
	}

	private _handleDatagram(datagram: Buffer, rinfo: RemoteInfo): void {
		if (this._state === 'closed' || this._state === 'failed') {
			return
		}

		const sourceHost = normalizeHost(rinfo.address)
		if (!this._peerLocked) {
			// Solo loopback: el primer datagrama DTLS válido fija el par.
			if (parseDtlsRecords(datagram) === null) {
				this._drop(1)
				return
			}

			this._peerHost = sourceHost
			this._peerPort = rinfo.port
			this._peerLocked = true
		} else if (sourceHost !== this._peerHost || rinfo.port !== this._peerPort) {
			// Origen distinto al relay esperado: descartar sin responder.
			this._diag.wrongSource += 1
			this._drop(1)
			return
		}

		this._lastInboundAt = Date.now()
		this._diag.datagramsIn += 1
		if (isStunDatagram(datagram)) {
			this._diag.stunIn += 1
			// STUN crudo del relay: al WASM tal cual, sin responderlo aquí.
			this._stats.receivedPackets += 1
			this._stats.receivedBytes += datagram.length
			this._options.onStunMessage?.(new Uint8Array(datagram))
			return
		}

		const records = parseDtlsRecords(datagram)
		if (!records) {
			this._diag.unparseable += 1
			this._drop(1)
			return
		}

		for (const record of records) {
			this._handleRecord(record)
			if (this.state === 'failed' || this.state === 'closed') {
				return
			}
		}
	}

	private _handleRecord(record: DtlsRecord): void {
		if (record.epoch === 0) {
			this._diag.recordsEpoch0 += 1
			if (record.type === RecordType.Handshake) this._diag.handshakeIn += 1
			else if (record.type === RecordType.ChangeCipherSpec) this._diag.ccsIn += 1
			else if (record.type === RecordType.Alert) this._diag.alertIn += 1
			else if (record.type === RecordType.ApplicationData) this._diag.appDataIn += 1
			if (record.type === RecordType.Handshake) {
				this._handleHandshakeFragment(record.fragment)
			} else if (record.type === RecordType.ChangeCipherSpec) {
				if (record.fragment.length === 1 && u8(record.fragment, 0) === 1) {
					if (
						this._receivedChangeCipherSpec &&
						((this._dtlsEstablished && this._options.role === 'server') ||
							(!this._dtlsEstablished && this._clientFlightSent))
					) {
						this._resendLastFlightThrottled()
					}

					this._receivedChangeCipherSpec = true
					if (this._pendingFinished) {
						const pending = this._pendingFinished
						this._pendingFinished = null
						this._handleFinished(pending)
					}
				} else {
					this._drop(1)
				}
			} else if (record.type === RecordType.Alert) {
				this._handleAlert(record.fragment)
			} else {
				this._drop(1)
			}

			return
		}

		this._diag.recordsEpoch1 += 1
		if (record.type === RecordType.Handshake) this._diag.handshakeIn += 1
		else if (record.type === RecordType.Alert) this._diag.alertIn += 1
		else if (record.type === RecordType.ApplicationData) this._diag.appDataIn += 1
		if (record.epoch !== 1 || !this._readKey || !this._readIv) {
			this._diag.epoch1NoKey += 1
			this._drop(1)
			return
		}

		if (!this._replayWindow.check(record.seq)) {
			this._diag.replayDropped += 1
			this._drop(1)
			return
		}

		if (
			record.fragment.length >= 8 &&
			(u16(record.fragment, 0) !== record.epoch || record.fragment.readUIntBE(2, 6) !== record.seq)
		) {
			this._diag.explicitNonceDiffers += 1
		}

		const plaintext = dtlsAeadDecrypt(
			this._readKey,
			this._readIv,
			record.epoch,
			record.seq,
			record.type,
			record.fragment
		)
		if (!plaintext) {
			this._diag.decryptFailed += 1
			this._drop(1)
			return
		}

		this._diag.decryptOk += 1
		this._replayWindow.commit(record.seq)
		if (record.type === RecordType.ApplicationData) {
			if (!this._dtlsEstablished) {
				this._drop(1)
				return
			}

			this._handleSctpPacket(plaintext)
		} else if (record.type === RecordType.Handshake) {
			this._handleHandshakeFragment(plaintext)
		} else if (record.type === RecordType.Alert) {
			this._handleAlert(plaintext)
		} else {
			this._drop(1)
		}
	}

	private _handleAlert(fragment: Buffer): void {
		if (fragment.length < 2) {
			this._drop(1)
			return
		}

		const level = u8(fragment, 0)
		const description = u8(fragment, 1)
		if (description === 0) {
			// close_notify
			if (this._state === 'open') {
				this._cleanup()
				this._setState('closed', 'peer-close-notify')
			} else {
				this._fail('peer-close-notify')
			}

			return
		}

		// Solo nivel/descripción/estado: sin endpoint ni contenido.
		this._log('[MANUAL RELAY ALERT]', {
			level,
			description,
			state: this._state,
			role: this._options.role,
			stage: this._clientFlightSent
				? 'client-flight-sent'
				: this._serverRandom
					? 'server-hello'
					: this._cookie
						? 'hello-verify'
						: 'client-hello'
		})
		if (level === 2) {
			this._fail(`dtls-alert-${description}`)
		} else {
			this._drop(1)
		}
	}

	// ---------------------------------------------------------------------
	// DTLS 1.2: vuelos de handshake
	// ---------------------------------------------------------------------

	private _plainRecord(type: number, fragment: Buffer): Buffer {
		return encodeDtlsRecord(type, 0, this._sendSeqEpoch0++, fragment)
	}

	private _protectedRecord(type: number, fragment: Buffer): Buffer {
		if (!this._writeKey || !this._writeIv) {
			throw new ManualRelayError('keys-not-derived')
		}

		const seq = this._sendSeqEpoch1++
		const protectedFragment = dtlsAeadEncrypt(this._writeKey, this._writeIv, 1, seq, type, fragment)
		return encodeDtlsRecord(type, 1, seq, protectedFragment)
	}

	private _nextHandshake(type: number, body: Buffer, addToTranscript = true): Buffer {
		const message = buildHandshakeMessage(type, this._handshakeSeqOut++, body)
		if (addToTranscript) {
			this._transcript.push(message)
		}

		return message
	}

	private _transcriptHash(): Buffer {
		return sha256(concat(this._transcript))
	}

	/** Handshake messages crudos del transcript (sin hashear). */
	private _transcriptMessages(): Buffer {
		return concat(this._transcript)
	}

	private _sendFlight(datagrams: Buffer[], retransmit: boolean): void {
		this._lastFlight = datagrams
		this._flightBackoffMs = FLIGHT_RETRANSMIT_INITIAL_MS
		for (const datagram of datagrams) {
			this._sendDatagram(datagram)
		}

		if (this._flightTimer) {
			clearTimeout(this._flightTimer)
			this._flightTimer = null
		}

		if (retransmit) {
			this._scheduleFlightRetransmit()
		}
	}

	private _scheduleFlightRetransmit(): void {
		if (this._flightTimer) {
			clearTimeout(this._flightTimer)
		}

		this._flightTimer = setTimeout(() => {
			if (this._state !== 'dtls-handshake' || this._lastFlight.length === 0) {
				return
			}

			this._diag.flightRetransmits += 1
			for (const datagram of this._lastFlight) {
				this._sendDatagram(datagram)
			}

			this._flightBackoffMs = Math.min(FLIGHT_RETRANSMIT_MAX_MS, this._flightBackoffMs * 2)
			this._scheduleFlightRetransmit()
		}, this._flightBackoffMs)
		this._flightTimer.unref?.()
	}

	private _stopFlightRetransmit(): void {
		if (this._flightTimer) {
			clearTimeout(this._flightTimer)
			this._flightTimer = null
		}
	}

	private _resendLastFlightThrottled(): void {
		const now = Date.now()
		if (now - this._lastFlightResendAt < 200 || this._lastFlight.length === 0) {
			return
		}

		this._lastFlightResendAt = now
		for (const datagram of this._lastFlight) {
			this._sendDatagram(datagram)
		}
	}

	private _ensureLocalIdentity(): void {
		if (!this._localCert) {
			this._localCert = createSelfSignedCertificate()
		}

		if (!this._ecdhePrivate || !this._ecdhePoint) {
			const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
			this._ecdhePrivate = privateKey
			this._ecdhePoint = ecPublicPoint(publicKey)
		}
	}

	private _sendClientHello(): void {
		this._ensureLocalIdentity()
		this._clientRandom ??= randomBytes(32)
		const cookie = this._cookie ?? Buffer.alloc(0)
		// ClientHello mínimo: solo supported_groups y signature_algorithms.
		// En vivo (2026-12-21) el relay respondió alert fatal inmediato a un
		// ClientHello que además ofrecía extended_master_secret y
		// ec_point_formats; el cliente manual auditado que sí conecta no
		// ofrece ninguna de las dos. Sin EMS ofrecido, el master secret se
		// deriva por la vía clásica salvo que el ServerHello lo imponga.
		const extensions = buildExtensions([
			{ type: 0x000a, data: concat([writeU16(2), writeU16(NAMED_CURVE_SECP256R1)]) }, // supported_groups
			{ type: 0x000d, data: concat([writeU16(2), writeU16(SIGALG_ECDSA_SECP256R1_SHA256)]) } // signature_algorithms
		])
		const body = concat([
			writeU16(DTLS_VERSION_12),
			this._clientRandom,
			Buffer.from([0]), // session_id vacío
			Buffer.from([cookie.length]),
			cookie,
			writeU16(2),
			writeU16(CIPHER_SUITE_ECDHE_ECDSA_AES128_GCM_SHA256),
			Buffer.from([1, 0]), // compression: null
			extensions
		])
		const message = buildHandshakeMessage(HandshakeType.ClientHello, this._handshakeSeqOut++, body)
		// El primer ClientHello no entra al transcript si llega
		// HelloVerifyRequest; se confirma al recibir ServerHello.
		this._pendingClientHello = message
		this._sendFlight([this._plainRecord(RecordType.Handshake, message)], true)
	}

	private _handleHandshakeFragment(fragment: Buffer): void {
		const messages = parseHandshakeMessages(fragment)
		if (!messages) {
			this._drop(1)
			return
		}

		for (const message of messages) {
			const complete = this._reassembleHandshake(message)
			if (!complete) {
				continue
			}

			if (this._processedHandshakeSeqs.has(complete.seq)) {
				// Retransmisión del vuelo del par: reenviar el nuestro.
				this._diag.duplicateHandshake += 1
				this._resendLastFlightThrottled()
				continue
			}

			this._processedHandshakeSeqs.add(complete.seq)
			this._handleHandshakeMessage(complete)
			if (this.state === 'failed' || this.state === 'closed') {
				return
			}
		}
	}

	private _reassembleHandshake(message: DtlsHandshakeMessage): DtlsHandshakeMessage | null {
		if (message.fragmentOffset === 0 && message.fragmentLength === message.totalLength) {
			return message
		}

		let entry = this._handshakeFragments.get(message.seq)
		if (!entry) {
			entry = { type: message.type, total: message.totalLength, parts: new Map(), received: 0 }
			this._handshakeFragments.set(message.seq, entry)
		}

		if (entry.type !== message.type || entry.total !== message.totalLength) {
			this._drop(1)
			return null
		}

		if (!entry.parts.has(message.fragmentOffset)) {
			entry.parts.set(message.fragmentOffset, message.body)
			entry.received += message.body.length
		}

		if (entry.received < entry.total) {
			return null
		}

		const body = Buffer.alloc(entry.total)
		for (const [offset, part] of entry.parts) {
			if (offset + part.length > entry.total) {
				this._handshakeFragments.delete(message.seq)
				this._drop(1)
				return null
			}

			part.copy(body, offset)
		}

		this._handshakeFragments.delete(message.seq)
		return {
			type: entry.type,
			seq: message.seq,
			fragmentOffset: 0,
			fragmentLength: entry.total,
			totalLength: entry.total,
			body,
			normalized: buildHandshakeMessage(entry.type, message.seq, body)
		}
	}

	private _handleHandshakeMessage(message: DtlsHandshakeMessage): void {
		const role = this._options.role
		if (message.type === HandshakeType.HelloVerifyRequest && role === 'client') {
			this._handleHelloVerifyRequest(message)
			return
		}

		if (message.type === HandshakeType.Finished) {
			this._handleFinished(message)
			return
		}

		if (this._dtlsEstablished) {
			this._drop(1)
			return
		}

		// El ClientHello confirmado entra al transcript antes del
		// ServerHello; en rol servidor el ClientHello recibido abre el suyo.
		if (role === 'client' && message.type === HandshakeType.ServerHello && this._pendingClientHello) {
			this._transcript.push(this._pendingClientHello)
			this._pendingClientHello = null
		}

		if (message.type === HandshakeType.CertificateVerify) {
			this._handleCertificateVerify(message)
			return
		}

		this._transcript.push(message.normalized)
		switch (message.type) {
			case HandshakeType.ClientHello:
				if (role !== 'server') {
					this._fail('unexpected-client-hello')
					return
				}

				this._handleClientHello(message)
				break
			case HandshakeType.ServerHello:
				if (role !== 'client') {
					this._fail('unexpected-server-hello')
					return
				}

				this._handleServerHello(message)
				break
			case HandshakeType.Certificate:
				this._handleCertificate(message)
				break
			case HandshakeType.ServerKeyExchange:
				if (role !== 'client') {
					this._fail('unexpected-server-key-exchange')
					return
				}

				this._handleServerKeyExchange(message)
				break
			case HandshakeType.CertificateRequest:
				if (role !== 'client') {
					this._fail('unexpected-certificate-request')
					return
				}

				this._certRequested = true
				break
			case HandshakeType.ServerHelloDone:
				if (role !== 'client') {
					this._fail('unexpected-server-hello-done')
					return
				}

				this._sendClientFlight()
				break
			case HandshakeType.ClientKeyExchange:
				if (role !== 'server') {
					this._fail('unexpected-client-key-exchange')
					return
				}

				this._handleClientKeyExchange(message)
				break
			default:
				this._fail('unexpected-handshake-message')
		}
	}

	private _handleHelloVerifyRequest(message: DtlsHandshakeMessage): void {
		// HelloVerifyRequest no entra al transcript y el primer
		// ClientHello tampoco (RFC 6347 §4.2.1).
		if (this._serverRandom || this._cookie) {
			this._drop(1)
			return
		}

		const body = message.body
		if (body.length < 3) {
			this._fail('bad-hello-verify-request')
			return
		}

		const cookieLength = u8(body, 2)
		if (3 + cookieLength > body.length) {
			this._fail('bad-hello-verify-request')
			return
		}

		this._cookie = Buffer.from(body.subarray(3, 3 + cookieLength))
		this._stopFlightRetransmit()
		// El segundo ClientHello reinicia message_seq a 0 (el record seq
		// epoch 0 continúa); sin reset el relay lo trata como vuelo
		// desordenado. En vivo (2026-12-21) alert 51 decrypt_error en los
		// 3 relays con el seq sin resetear.
		this._handshakeSeqOut = 0
		this._sendClientHello()
	}

	private _handleServerHello(message: DtlsHandshakeMessage): void {
		const body = message.body
		// version(2) + random(32) + session_id(len1) + cipher(2) + compression(1)
		if (body.length < 38) {
			this._fail('bad-server-hello')
			return
		}

		const version = u16(body, 0)
		if (version !== DTLS_VERSION_12 && version !== DTLS_VERSION_10) {
			this._fail('bad-server-hello-version')
			return
		}

		this._serverRandom = Buffer.from(body.subarray(2, 34))
		const sessionIdLength = u8(body, 34)
		const cipherOffset = 35 + sessionIdLength
		if (cipherOffset + 3 > body.length) {
			this._fail('bad-server-hello')
			return
		}

		if (u16(body, cipherOffset) !== CIPHER_SUITE_ECDHE_ECDSA_AES128_GCM_SHA256) {
			this._fail('unsupported-cipher-suite')
			return
		}

		if (u8(body, cipherOffset + 2) !== 0) {
			this._fail('unsupported-compression')
			return
		}

		const extensions = parseExtensions(body, cipherOffset + 3)
		if (!extensions) {
			this._fail('bad-server-hello-extensions')
			return
		}

		this._extendedMasterSecret = extensions.some(ext => ext.type === 0x0017)
		this._stopFlightRetransmit()
	}

	private _handleCertificate(message: DtlsHandshakeMessage): void {
		const body = message.body
		if (body.length < 3) {
			this._fail('bad-certificate')
			return
		}

		const listLength = u24(body, 0)
		if (3 + listLength > body.length || listLength < 3) {
			this._fail('bad-certificate')
			return
		}

		const certLength = u24(body, 3)
		if (certLength === 0 || 6 + certLength > 3 + listLength) {
			this._fail('bad-certificate')
			return
		}

		const certDer = Buffer.from(body.subarray(6, 6 + certLength))
		const expected = this._options.expectedFingerprint
		if (expected && !fingerprintMatches(certDer, expected)) {
			this._fail('fingerprint-mismatch')
			return
		}

		const publicKey = certEcdsaPublicKey(certDer)
		if (!publicKey) {
			this._fail('bad-peer-certificate')
			return
		}

		this._peerCertDer = certDer
		this._peerPublicKey = publicKey
		this._peerFingerprint = sha256Fingerprint(certDer)
	}

	private _handleServerKeyExchange(message: DtlsHandshakeMessage): void {
		const body = message.body
		// curve_type(1) + named_curve(2) + point(len1) + sigalg(2) + sig(len2)
		if (body.length < 5 || u8(body, 0) !== 3 || u16(body, 1) !== NAMED_CURVE_SECP256R1) {
			this._fail('bad-server-key-exchange')
			return
		}

		const pointLength = u8(body, 3)
		const paramsLength = 4 + pointLength
		if (paramsLength + 4 > body.length) {
			this._fail('bad-server-key-exchange')
			return
		}

		const point = body.subarray(4, paramsLength)
		if (!importEcPoint(Buffer.from(point))) {
			this._fail('bad-server-ecdh-point')
			return
		}

		if (u16(body, paramsLength) !== SIGALG_ECDSA_SECP256R1_SHA256) {
			this._fail('unsupported-signature-algorithm')
			return
		}

		const signatureLength = u16(body, paramsLength + 2)
		if (paramsLength + 4 + signatureLength > body.length) {
			this._fail('bad-server-key-exchange')
			return
		}

		if (!this._peerPublicKey || !this._clientRandom || !this._serverRandom) {
			this._fail('handshake-order')
			return
		}

		const signed = concat([this._clientRandom, this._serverRandom, body.subarray(0, paramsLength)])
		const signature = body.subarray(paramsLength + 4, paramsLength + 4 + signatureLength)
		let valid = false
		try {
			valid = cryptoVerify('sha256', signed, { key: this._peerPublicKey, dsaEncoding: 'der' }, signature)
		} catch {
			valid = false
		}

		if (!valid) {
			this._fail('bad-server-key-exchange-signature')
			return
		}

		this._peerEcdhePoint = Buffer.from(point)
	}

	private _certificateBody(): Buffer {
		this._ensureLocalIdentity()
		const certDer = this._localCert?.certDer ?? Buffer.alloc(0)
		const entry = concat([writeU24(certDer.length), certDer])
		return concat([writeU24(entry.length), entry])
	}

	private _deriveKeys(peerPoint: Buffer): boolean {
		if (!this._ecdhePrivate || !this._clientRandom || !this._serverRandom) {
			return false
		}

		const peerPublicKey = importEcPoint(peerPoint)
		if (!peerPublicKey) {
			return false
		}

		let premaster: Buffer
		try {
			premaster = diffieHellman({ privateKey: this._ecdhePrivate, publicKey: peerPublicKey })
		} catch {
			return false
		}

		if (premaster.length < 32) {
			premaster = concat([Buffer.alloc(32 - premaster.length), premaster])
		}

		const masterSecret = this._extendedMasterSecret
			? dtlsPrf(premaster, 'extended master secret', this._transcriptHash(), 48)
			: dtlsPrf(premaster, 'master secret', concat([this._clientRandom, this._serverRandom]), 48)
		this._masterSecret = masterSecret
		const keyBlock = dtlsPrf(masterSecret, 'key expansion', concat([this._serverRandom, this._clientRandom]), 40)
		const clientWriteKey = keyBlock.subarray(0, 16)
		const serverWriteKey = keyBlock.subarray(16, 32)
		const clientWriteIv = keyBlock.subarray(32, 36)
		const serverWriteIv = keyBlock.subarray(36, 40)
		if (this._options.role === 'client') {
			this._writeKey = Buffer.from(clientWriteKey)
			this._writeIv = Buffer.from(clientWriteIv)
			this._readKey = Buffer.from(serverWriteKey)
			this._readIv = Buffer.from(serverWriteIv)
		} else {
			this._writeKey = Buffer.from(serverWriteKey)
			this._writeIv = Buffer.from(serverWriteIv)
			this._readKey = Buffer.from(clientWriteKey)
			this._readIv = Buffer.from(clientWriteIv)
		}

		return true
	}

	private _finishedBody(label: 'client finished' | 'server finished'): Buffer {
		if (!this._masterSecret) {
			throw new ManualRelayError('keys-not-derived')
		}

		return dtlsPrf(this._masterSecret, label, this._transcriptHash(), 12)
	}

	private _sendClientFlight(): void {
		if (this._clientFlightSent) {
			this._resendLastFlightThrottled()
			return
		}

		if (!this._peerCertDer || !this._peerEcdhePoint || !this._serverRandom) {
			this._fail('incomplete-server-flight')
			return
		}

		this._ensureLocalIdentity()
		this._clientFlightSent = true
		const plainMessages: Buffer[] = []
		if (this._certRequested) {
			plainMessages.push(this._nextHandshake(HandshakeType.Certificate, this._certificateBody()))
		}

		const point = this._ecdhePoint ?? Buffer.alloc(0)
		const ckeBody = concat([Buffer.from([point.length]), point])
		plainMessages.push(this._nextHandshake(HandshakeType.ClientKeyExchange, ckeBody))
		// Con EMS, el session hash cubre hasta ClientKeyExchange inclusive.
		if (!this._deriveKeys(this._peerEcdhePoint)) {
			this._fail('key-derivation-failed')
			return
		}

		if (this._certRequested) {
			// RFC 5246 §7.4.8: CertificateVerify firma la concatenación de
			// handshake_messages; el hash SHA-256 va dentro de la firma.
			// Firmar el hash ya calculado (doble hash) solo lo aceptaba
			// nuestro propio verificador: el relay respondió alert 51
			// decrypt_error en vivo (2026-12-21, etapa client-flight-sent).
			const signature = cryptoSign('sha256', this._transcriptMessages(), {
				key: this._localCert?.privateKey as KeyObject,
				dsaEncoding: 'der'
			})
			const cvBody = concat([writeU16(SIGALG_ECDSA_SECP256R1_SHA256), writeU16(signature.length), signature])
			plainMessages.push(this._nextHandshake(HandshakeType.CertificateVerify, cvBody))
		}

		const finishedMessage = this._nextHandshake(HandshakeType.Finished, this._finishedBody('client finished'))
		// Todo el vuelo en un solo datagrama, como el cliente manual
		// auditado que sí conecta; partido en dos, el relay respondió
		// alert 51 decrypt_error en vivo (2026-12-21).
		const datagram = concat([
			this._plainRecord(RecordType.Handshake, concat(plainMessages)),
			this._plainRecord(RecordType.ChangeCipherSpec, Buffer.from([1])),
			this._protectedRecord(RecordType.Handshake, finishedMessage)
		])
		this._sendFlight([datagram], true)
	}

	private _handleClientHello(message: DtlsHandshakeMessage): void {
		const body = message.body
		// version(2) + random(32) + session_id(len1) + cookie(len1) +
		// cipher_suites(len2) + compression(len1) + extensions
		if (body.length < 38) {
			this._fail('bad-client-hello')
			return
		}

		const version = u16(body, 0)
		if (version !== DTLS_VERSION_12 && version !== DTLS_VERSION_10) {
			this._fail('bad-client-hello-version')
			return
		}

		this._clientRandom = Buffer.from(body.subarray(2, 34))
		let cursor = 35 + u8(body, 34)
		if (cursor >= body.length) {
			this._fail('bad-client-hello')
			return
		}

		cursor += 1 + u8(body, cursor)
		if (cursor + 2 > body.length) {
			this._fail('bad-client-hello')
			return
		}

		const suitesLength = u16(body, cursor)
		cursor += 2
		if (cursor + suitesLength > body.length || suitesLength % 2 !== 0) {
			this._fail('bad-client-hello')
			return
		}

		let offersSuite = false
		for (let i = 0; i < suitesLength; i += 2) {
			if (u16(body, cursor + i) === CIPHER_SUITE_ECDHE_ECDSA_AES128_GCM_SHA256) {
				offersSuite = true
			}
		}

		cursor += suitesLength
		if (!offersSuite || cursor >= body.length) {
			this._fail('unsupported-cipher-suite')
			return
		}

		const compressionLength = u8(body, cursor)
		cursor += 1
		if (cursor + compressionLength > body.length) {
			this._fail('bad-client-hello')
			return
		}

		let offersNullCompression = false
		for (let i = 0; i < compressionLength; i++) {
			if (u8(body, cursor + i) === 0) {
				offersNullCompression = true
			}
		}

		cursor += compressionLength
		if (!offersNullCompression) {
			this._fail('unsupported-compression')
			return
		}

		const extensions = parseExtensions(body, cursor)
		if (!extensions) {
			this._fail('bad-client-hello-extensions')
			return
		}

		this._extendedMasterSecret = extensions.some(ext => ext.type === 0x0017)
		this._sendServerFlight()
	}

	private _sendServerFlight(): void {
		if (this._serverFlightSent) {
			this._resendLastFlightThrottled()
			return
		}

		this._ensureLocalIdentity()
		this._serverFlightSent = true
		this._serverRandom = randomBytes(32)
		const serverHelloExtensions = this._extendedMasterSecret
			? buildExtensions([{ type: 0x0017, data: Buffer.alloc(0) }])
			: Buffer.alloc(0)
		const serverHelloBody = concat([
			writeU16(DTLS_VERSION_12),
			this._serverRandom,
			Buffer.from([0]),
			writeU16(CIPHER_SUITE_ECDHE_ECDSA_AES128_GCM_SHA256),
			Buffer.from([0]),
			serverHelloExtensions
		])
		const point = this._ecdhePoint ?? Buffer.alloc(0)
		const skeParams = concat([Buffer.from([3]), writeU16(NAMED_CURVE_SECP256R1), Buffer.from([point.length]), point])
		const skeSignature = cryptoSign(
			'sha256',
			concat([this._clientRandom ?? Buffer.alloc(0), this._serverRandom, skeParams]),
			{ key: this._localCert?.privateKey as KeyObject, dsaEncoding: 'der' }
		)
		const skeBody = concat([
			skeParams,
			writeU16(SIGALG_ECDSA_SECP256R1_SHA256),
			writeU16(skeSignature.length),
			skeSignature
		])
		// CertificateRequest: tipos ecdsa_sign(64), sigalg 0x0403, sin CAs.
		const certRequestBody = concat([
			Buffer.from([1, 64]),
			writeU16(2),
			writeU16(SIGALG_ECDSA_SECP256R1_SHA256),
			writeU16(0)
		])
		const messages = [
			this._nextHandshake(HandshakeType.ServerHello, serverHelloBody),
			this._nextHandshake(HandshakeType.Certificate, this._certificateBody()),
			this._nextHandshake(HandshakeType.ServerKeyExchange, skeBody),
			this._nextHandshake(HandshakeType.CertificateRequest, certRequestBody),
			this._nextHandshake(HandshakeType.ServerHelloDone, Buffer.alloc(0))
		]
		this._sendFlight([this._plainRecord(RecordType.Handshake, concat(messages))], true)
	}

	private _handleClientKeyExchange(message: DtlsHandshakeMessage): void {
		const body = message.body
		if (body.length < 1) {
			this._fail('bad-client-key-exchange')
			return
		}

		const pointLength = u8(body, 0)
		if (1 + pointLength > body.length) {
			this._fail('bad-client-key-exchange')
			return
		}

		const point = Buffer.from(body.subarray(1, 1 + pointLength))
		if (!importEcPoint(point)) {
			this._fail('bad-client-ecdh-point')
			return
		}

		this._peerEcdhePoint = point
		// El transcript ya incluye ClientKeyExchange (EMS) en este punto.
		if (!this._deriveKeys(point)) {
			this._fail('key-derivation-failed')
		}
	}

	private _handleCertificateVerify(message: DtlsHandshakeMessage): void {
		const body = message.body
		if (body.length < 4 || u16(body, 0) !== SIGALG_ECDSA_SECP256R1_SHA256) {
			this._fail('bad-certificate-verify')
			return
		}

		const signatureLength = u16(body, 2)
		if (4 + signatureLength > body.length || !this._peerPublicKey) {
			this._fail('bad-certificate-verify')
			return
		}

		const signature = body.subarray(4, 4 + signatureLength)
		let valid = false
		try {
			// Igual que al firmar: verificar sobre los handshake_messages
			// crudos, no sobre su hash (RFC 5246 §7.4.8).
			valid = cryptoVerify(
				'sha256',
				this._transcriptMessages(),
				{ key: this._peerPublicKey, dsaEncoding: 'der' },
				signature
			)
		} catch {
			valid = false
		}

		if (!valid) {
			this._fail('bad-certificate-verify-signature')
			return
		}

		this._peerCertificateVerified = true
		this._transcript.push(message.normalized)
	}

	private _handleFinished(message: DtlsHandshakeMessage): void {
		this._diag.finishedIn += 1
		if (!this._masterSecret) {
			this._fail('unexpected-finished')
			return
		}

		if (!this._receivedChangeCipherSpec) {
			// Finished cifrado llegó antes que su CCS (reorden UDP): se
			// procesa al llegar el CCS en vez de fallar el handshake.
			this._pendingFinished = message
			return
		}

		if (message.body.length !== 12) {
			this._fail('bad-finished')
			return
		}

		const isClientRole = this._options.role === 'client'
		if (!isClientRole && (!this._peerCertDer || !this._peerCertificateVerified || !this._peerEcdhePoint)) {
			// En rol servidor exigimos certificado del relay (huella ya
			// verificada al recibirlo) antes de aceptar su Finished.
			this._fail('peer-certificate-required')
			return
		}

		const expected = this._finishedBody(isClientRole ? 'server finished' : 'client finished')
		if (!timingSafeEqual(expected, message.body)) {
			this._fail('bad-finished-verify-data')
			return
		}

		this._transcript.push(message.normalized)
		this._stopFlightRetransmit()
		if (!isClientRole) {
			const finishedMessage = this._nextHandshake(HandshakeType.Finished, this._finishedBody('server finished'))
			const datagram = concat([
				this._plainRecord(RecordType.ChangeCipherSpec, Buffer.from([1])),
				this._protectedRecord(RecordType.Handshake, finishedMessage)
			])
			// Sin timer: se reenvía si el cliente retransmite su vuelo.
			this._sendFlight([datagram], false)
		}

		this._dtlsEstablished = true
		this._setState('sctp-handshake')
		this._log('[MANUAL RELAY DTLS OPEN]', { role: this._options.role })
		if (isClientRole) {
			this._startSctpClient()
		}
	}

	// ---------------------------------------------------------------------
	// SCTP (RFC 4960): asociación, DATA/SACK, heartbeat
	// ---------------------------------------------------------------------

	private _randomNonZeroU32(): number {
		let value = 0
		while (value === 0) {
			value = randomBytes(4).readUInt32BE(0)
		}

		return value
	}

	private _sendSctp(chunks: SctpChunk[], vtag = this._peerVtag): void {
		if (!this._dtlsEstablished) {
			return
		}

		const packet = buildSctpPacket(SCTP_PORT, SCTP_PORT, vtag, chunks)
		this._sendDatagram(this._protectedRecord(RecordType.ApplicationData, packet))
	}

	private _initChunkBody(localVtag: number, initialTsn: number): Buffer {
		const fixed = Buffer.alloc(16)
		fixed.writeUInt32BE(localVtag >>> 0, 0)
		fixed.writeUInt32BE(SCTP_ADVERTISED_RWND, 4)
		fixed.writeUInt16BE(65535, 8) // streams salientes
		fixed.writeUInt16BE(65535, 10) // streams entrantes
		fixed.writeUInt32BE(initialTsn >>> 0, 12)
		// Supported Extensions (0x8008): RE-CONFIG + FORWARD-TSN.
		const supported = buildSctpParameter(0x8008, Buffer.from([SctpChunkType.Reconfig, SctpChunkType.ForwardTsn]))
		// Forward TSN Supported (0xc000), vacío.
		const forwardTsn = buildSctpParameter(0xc000, Buffer.alloc(0))
		return concat([fixed, supported, forwardTsn])
	}

	private _startSctpClient(): void {
		this._localVtag = this._randomNonZeroU32()
		this._localInitialTsn = this._randomNonZeroU32()
		this._nextTsn = this._localInitialTsn
		this._peerCumAck = (this._localInitialTsn - 1) >>> 0
		this._sctpState = 'cookie-wait'
		this._sctpBackoffMs = FLIGHT_RETRANSMIT_INITIAL_MS
		this._sendInit()
		this._scheduleSctpRetransmit()
	}

	private _sendInit(): void {
		this._sendSctp(
			[{ type: SctpChunkType.Init, flags: 0, body: this._initChunkBody(this._localVtag, this._localInitialTsn) }],
			0
		)
	}

	private _scheduleSctpRetransmit(): void {
		if (this._sctpRetransmitTimer) {
			clearTimeout(this._sctpRetransmitTimer)
		}

		this._sctpRetransmitTimer = setTimeout(() => {
			if (this._sctpState === 'cookie-wait') {
				this._sendInit()
			} else if (this._sctpState === 'cookie-echoed' && this._pendingCookie) {
				this._sendSctp([{ type: SctpChunkType.CookieEcho, flags: 0, body: this._pendingCookie }])
			} else {
				return
			}

			this._sctpBackoffMs = Math.min(FLIGHT_RETRANSMIT_MAX_MS, this._sctpBackoffMs * 2)
			this._scheduleSctpRetransmit()
		}, this._sctpBackoffMs)
		this._sctpRetransmitTimer.unref?.()
	}

	private _stopSctpRetransmit(): void {
		if (this._sctpRetransmitTimer) {
			clearTimeout(this._sctpRetransmitTimer)
			this._sctpRetransmitTimer = null
		}
	}

	private _handleSctpPacket(packet: Buffer): void {
		const parsed = parseSctpPacket(packet)
		if (parsed?.srcPort !== SCTP_PORT || parsed?.dstPort !== SCTP_PORT) {
			this._drop(1)
			return
		}

		for (const chunk of parsed.chunks) {
			this._handleSctpChunk(chunk, parsed.vtag)
			if (this.state === 'failed' || this.state === 'closed') {
				return
			}
		}
	}

	private _handleSctpChunk(chunk: SctpChunk, vtag: number): void {
		switch (chunk.type) {
			case SctpChunkType.Init:
				if (vtag !== 0) {
					this._drop(1)
					return
				}

				this._handleSctpInit(chunk)
				break
			case SctpChunkType.InitAck:
				if (vtag !== this._localVtag || this._sctpState !== 'cookie-wait') {
					this._drop(1)
					return
				}

				this._handleSctpInitAck(chunk)
				break
			case SctpChunkType.CookieEcho:
				if (vtag !== this._localVtag) {
					this._drop(1)
					return
				}

				this._handleCookieEcho(chunk)
				break
			case SctpChunkType.CookieAck:
				if (vtag !== this._localVtag || this._sctpState !== 'cookie-echoed') {
					this._drop(1)
					return
				}

				this._sctpEstablished()
				break
			case SctpChunkType.Data:
				if (vtag !== this._localVtag || this._sctpState !== 'established') {
					this._drop(1)
					return
				}

				this._handleSctpData(chunk)
				break
			case SctpChunkType.Sack:
				if (vtag !== this._localVtag) {
					this._drop(1)
					return
				}

				if (this._sctpState === 'cookie-echoed') {
					this._sctpEstablished()
				}

				if (this._sctpState === 'established') {
					this._handleSack(chunk)
				}

				break
			case SctpChunkType.Heartbeat:
				if (vtag !== this._localVtag) {
					this._drop(1)
					return
				}

				this._handleHeartbeat(chunk)
				break
			case SctpChunkType.HeartbeatAck:
				if (vtag !== this._localVtag) {
					this._drop(1)
					return
				}

				this._handleHeartbeatAck(chunk)
				break
			case SctpChunkType.Abort:
				this._fail('sctp-abort')
				break
			case SctpChunkType.Shutdown:
				if (vtag === this._localVtag) {
					this._sendSctp([{ type: SctpChunkType.ShutdownAck, flags: 0, body: Buffer.alloc(0) }])
					if (this._state === 'open') {
						this._cleanup()
						this._setState('closed', 'sctp-shutdown')
					} else {
						this._fail('sctp-shutdown')
					}
				}

				break
			case SctpChunkType.ShutdownAck:
				if (vtag === this._localVtag) {
					this._sendSctp([{ type: SctpChunkType.ShutdownComplete, flags: 0, body: Buffer.alloc(0) }])
				}

				break
			case SctpChunkType.ForwardTsn:
				if (vtag === this._localVtag && this._sctpState === 'established') {
					this._handleForwardTsn(chunk)
				}

				break
			case SctpChunkType.Reconfig:
				if (vtag === this._localVtag && this._sctpState === 'established') {
					this._handleReconfig(chunk)
				}

				break
			case SctpChunkType.Error:
				this._drop(1)
				break
			default:
				// Chunk desconocido: los dos bits altos mandan (RFC 4960 §3.2).
				if ((chunk.type & 0xc0) === 0x40 || (chunk.type & 0xc0) === 0xc0) {
					this._sendSctp([
						{
							type: SctpChunkType.Error,
							flags: 0,
							body: concat([writeU16(6), writeU16(8), Buffer.from([chunk.type, 0, 0, 0])])
						}
					])
				}

				this._drop(1)
		}
	}

	private _parseInitBody(body: Buffer): { vtag: number; initialTsn: number; params: SctpParameter[] } | null {
		if (body.length < 16) {
			return null
		}

		const params = parseSctpParameters(body, 16)
		if (!params) {
			return null
		}

		return { vtag: u32(body, 0), initialTsn: u32(body, 12), params }
	}

	private _handleSctpInit(chunk: SctpChunk): void {
		const init = this._parseInitBody(chunk.body)
		if (!init || init.vtag === 0) {
			this._drop(1)
			return
		}

		if (this._sctpState === 'established') {
			// INIT repetido sobre asociación viva: re-INIT-ACK con los
			// mismos valores locales para no romper la asociación.
			const cookie = this._buildCookie(init.vtag, this._localVtag, init.initialTsn, this._localInitialTsn)
			this._sendSctp(
				[
					{
						type: SctpChunkType.InitAck,
						flags: 0,
						body: concat([this._initChunkBody(this._localVtag, this._localInitialTsn), buildSctpParameter(7, cookie)])
					}
				],
				init.vtag
			)
			return
		}

		// Respondedor (rol servidor DTLS) o INIT simultáneo: se adoptan los
		// valores del par y se responde INIT-ACK con cookie firmada.
		if (this._sctpState === 'idle') {
			this._localVtag = this._randomNonZeroU32()
			this._localInitialTsn = this._randomNonZeroU32()
			this._nextTsn = this._localInitialTsn
			this._peerCumAck = (this._localInitialTsn - 1) >>> 0
			this._sctpState = 'await-cookie-echo'
		}

		this._peerVtag = init.vtag
		this._peerInitialTsn = init.initialTsn
		this._recvCumTsn = (init.initialTsn - 1) >>> 0
		const cookie = this._buildCookie(init.vtag, this._localVtag, init.initialTsn, this._localInitialTsn)
		this._sendSctp(
			[
				{
					type: SctpChunkType.InitAck,
					flags: 0,
					body: concat([this._initChunkBody(this._localVtag, this._localInitialTsn), buildSctpParameter(7, cookie)])
				}
			],
			init.vtag
		)
	}

	private _buildCookie(peerVtag: number, localVtag: number, peerInitialTsn: number, localInitialTsn: number): Buffer {
		const fields = Buffer.alloc(24)
		fields.writeUInt32BE(peerVtag >>> 0, 0)
		fields.writeUInt32BE(localVtag >>> 0, 4)
		fields.writeUInt32BE(peerInitialTsn >>> 0, 8)
		fields.writeUInt32BE(localInitialTsn >>> 0, 12)
		fields.writeBigUInt64BE(BigInt(Date.now()), 16)
		const mac = createHmac('sha256', this._cookieSecret).update(fields).digest()
		return concat([fields, mac])
	}

	private _verifyCookie(cookie: Buffer): boolean {
		if (cookie.length !== 24 + 32) {
			return false
		}

		const fields = cookie.subarray(0, 24)
		const mac = createHmac('sha256', this._cookieSecret).update(fields).digest()
		if (!timingSafeEqual(mac, cookie.subarray(24))) {
			return false
		}

		const issuedAt = Number(fields.readBigUInt64BE(16))
		if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > 60000 || issuedAt - Date.now() > 60000) {
			return false
		}

		return (
			u32(fields, 0) === this._peerVtag &&
			u32(fields, 4) === this._localVtag &&
			u32(fields, 8) === this._peerInitialTsn &&
			u32(fields, 12) === this._localInitialTsn
		)
	}

	private _handleSctpInitAck(chunk: SctpChunk): void {
		const initAck = this._parseInitBody(chunk.body)
		if (!initAck || initAck.vtag === 0) {
			this._drop(1)
			return
		}

		const cookieParam = initAck.params.find(param => param.type === 7)
		if (!cookieParam || cookieParam.value.length === 0 || cookieParam.value.length > 4096) {
			this._fail('sctp-missing-cookie')
			return
		}

		this._peerVtag = initAck.vtag
		this._peerInitialTsn = initAck.initialTsn
		this._recvCumTsn = (initAck.initialTsn - 1) >>> 0
		this._pendingCookie = Buffer.from(cookieParam.value)
		this._sctpState = 'cookie-echoed'
		this._sctpBackoffMs = FLIGHT_RETRANSMIT_INITIAL_MS
		this._sendSctp([{ type: SctpChunkType.CookieEcho, flags: 0, body: this._pendingCookie }])
		this._scheduleSctpRetransmit()
	}

	private _handleCookieEcho(chunk: SctpChunk): void {
		if (this._sctpState === 'established') {
			// COOKIE-ECHO repetido: re-ACK sin tocar la asociación.
			if (this._verifyCookie(chunk.body)) {
				this._sendSctp([{ type: SctpChunkType.CookieAck, flags: 0, body: Buffer.alloc(0) }])
			} else {
				this._drop(1)
			}

			return
		}

		if (
			this._sctpState !== 'await-cookie-echo' &&
			this._sctpState !== 'cookie-wait' &&
			this._sctpState !== 'cookie-echoed'
		) {
			this._drop(1)
			return
		}

		if (!this._verifyCookie(chunk.body)) {
			this._drop(1)
			return
		}

		this._sendSctp([{ type: SctpChunkType.CookieAck, flags: 0, body: Buffer.alloc(0) }])
		this._sctpEstablished()
	}

	private _sctpEstablished(): void {
		if (this._sctpState === 'established') {
			return
		}

		this._sctpState = 'established'
		this._stopSctpRetransmit()
		if (this._handshakeTimer) {
			clearTimeout(this._handshakeTimer)
			this._handshakeTimer = null
		}

		this._setState('open')
		this._log('[MANUAL RELAY OPEN]', { role: this._options.role })
		this._connectResolve?.()
		this._connectResolve = null
		this._connectReject = null
		// Payloads tempranos bufferizados antes del handshake.
		const queued = this._payloadQueue
		this._payloadQueue = []
		this._payloadQueueBytes = 0
		for (const item of queued) {
			this._sendQueue.push(item.data)
		}

		this._pumpSendQueue()
		this._startHeartbeat()
	}

	private _pumpSendQueue(): void {
		if (this._sctpState !== 'established') {
			return
		}

		while (this._sendQueue.length > 0 && this._unacked.size < SCTP_MAX_UNACKED_DATA) {
			const payload = this._sendQueue[0]
			if (!payload) {
				break
			}

			// Un mensaje se fragmenta solo si cabe entero en la ventana.
			const fragmentCount = Math.max(1, Math.ceil(payload.length / SCTP_MAX_DATA_PAYLOAD))
			if (fragmentCount > SCTP_MAX_UNACKED_DATA - this._unacked.size && this._unacked.size > 0) {
				break
			}

			this._sendQueue.shift()
			this._sendDataMessage(payload)
		}

		if (this._unacked.size > 0) {
			this._scheduleRto()
		}
	}

	private _sendDataMessage(payload: Buffer): void {
		const ssn = this._nextSsn
		this._nextSsn = nextStreamSequence(this._nextSsn)
		const fragments: Buffer[] =
			payload.length === 0
				? [Buffer.alloc(0)]
				: Array.from({ length: Math.ceil(payload.length / SCTP_MAX_DATA_PAYLOAD) }, (_, i) =>
						payload.subarray(i * SCTP_MAX_DATA_PAYLOAD, (i + 1) * SCTP_MAX_DATA_PAYLOAD)
					)
		const chunks: SctpChunk[] = []
		fragments.forEach((fragment, index) => {
			const tsn = this._nextTsn
			this._nextTsn = (this._nextTsn + 1) >>> 0
			// unordered (0x04) + beginning (0x02) / ending (0x01)
			const flags = 0x04 | (index === 0 ? 0x02 : 0) | (index === fragments.length - 1 ? 0x01 : 0)
			this._unacked.set(tsn, {
				tsn,
				ssn,
				flags,
				payload: Buffer.from(fragment),
				sentAt: Date.now(),
				retransmitted: false
			})
			chunks.push({ type: SctpChunkType.Data, flags, body: this._dataChunkBody(tsn, ssn, fragment) })
		})
		// Un DATA por paquete: simplifica MTU y retransmisión selectiva.
		for (const chunk of chunks) {
			this._sendSctp([chunk])
		}

		this._stats.sentPackets += 1
		this._stats.sentBytes += payload.length
	}

	private _dataChunkBody(tsn: number, ssn: number, payload: Buffer): Buffer {
		const header = Buffer.alloc(12)
		header.writeUInt32BE(tsn >>> 0, 0)
		header.writeUInt16BE(0, 4) // stream 0
		header.writeUInt16BE(ssn & 0xffff, 6)
		header.writeUInt32BE(SCTP_PPID_WEBRTC, 8)
		return concat([header, payload])
	}

	private _handleSctpData(chunk: SctpChunk): void {
		const body = chunk.body
		if (body.length < 12) {
			this._drop(1)
			return
		}

		const tsn = u32(body, 0)
		const streamId = u16(body, 4)
		const ssn = u16(body, 6)
		const ppid = u32(body, 8)
		const payload = body.subarray(12)
		if (streamId !== 0 || ppid !== SCTP_PPID_WEBRTC) {
			this._drop(1)
			this._sendSack()
			return
		}

		// Dedup por TSN: duplicados se confirman con SACK, no se entregan.
		if (tsnDiff(tsn, this._recvCumTsn) <= 0 || this._recvAboveCum.has(tsn)) {
			this._dupTsns.push(tsn)
			this._drop(1)
			this._sendSack()
			return
		}

		this._recvAboveCum.add(tsn)
		while (this._recvAboveCum.has((this._recvCumTsn + 1) >>> 0)) {
			this._recvCumTsn = (this._recvCumTsn + 1) >>> 0
			this._recvAboveCum.delete(this._recvCumTsn)
		}

		this._deliverDataFragment(chunk.flags, tsn, ssn, Buffer.from(payload))
		this._sendSack()
	}

	private _deliverDataFragment(flags: number, tsn: number, ssn: number, payload: Buffer): void {
		const isBeginning = (flags & 0x02) !== 0
		const isEnding = (flags & 0x01) !== 0
		if (isBeginning && isEnding) {
			this._stats.receivedPackets += 1
			this._stats.receivedBytes += payload.length
			this._options.onMessage(new Uint8Array(payload))
			return
		}

		let entry = this._inboundFragments.get(ssn)
		if (!entry) {
			entry = { parts: new Map(), beginTsn: null, endTsn: null }
			this._inboundFragments.set(ssn, entry)
		}

		entry.parts.set(tsn, payload)
		if (isBeginning) {
			entry.beginTsn = tsn
		}

		if (isEnding) {
			entry.endTsn = tsn
		}

		if (entry.beginTsn === null || entry.endTsn === null) {
			return
		}

		const total = tsnDiff(entry.endTsn, entry.beginTsn) + 1
		if (total <= 0 || total > 1024 || entry.parts.size < total) {
			if (total <= 0 || total > 1024) {
				this._inboundFragments.delete(ssn)
				this._drop(1)
			}

			return
		}

		const parts: Buffer[] = []
		for (let i = 0; i < total; i++) {
			const part = entry.parts.get((entry.beginTsn + i) >>> 0)
			if (!part) {
				return
			}

			parts.push(part)
		}

		this._inboundFragments.delete(ssn)
		const message = concat(parts)
		this._stats.receivedPackets += 1
		this._stats.receivedBytes += message.length
		this._options.onMessage(new Uint8Array(message))
	}

	private _sendSack(): void {
		if (this._sctpState !== 'established') {
			return
		}

		const gapBlocks: Array<{ start: number; end: number }> = []
		const sorted = [...this._recvAboveCum].sort((a, b) => tsnDiff(a, b))
		for (const tsn of sorted) {
			const offset = tsnDiff(tsn, this._recvCumTsn)
			if (offset <= 0 || offset > 0xffff) {
				continue
			}

			const last = gapBlocks[gapBlocks.length - 1]
			if (last && offset === last.end + 1) {
				last.end = offset
			} else {
				gapBlocks.push({ start: offset, end: offset })
			}
		}

		const body = Buffer.alloc(12 + gapBlocks.length * 4 + this._dupTsns.length * 4)
		body.writeUInt32BE(this._recvCumTsn >>> 0, 0)
		body.writeUInt32BE(SCTP_ADVERTISED_RWND, 4)
		body.writeUInt16BE(gapBlocks.length, 8)
		body.writeUInt16BE(this._dupTsns.length, 10)
		gapBlocks.forEach((block, index) => {
			body.writeUInt16BE(block.start, 12 + index * 4)
			body.writeUInt16BE(block.end, 14 + index * 4)
		})
		this._dupTsns.forEach((tsn, index) => {
			body.writeUInt32BE(tsn >>> 0, 12 + gapBlocks.length * 4 + index * 4)
		})
		this._dupTsns = []
		this._sendSctp([{ type: SctpChunkType.Sack, flags: 0, body }])
	}

	private _handleSack(chunk: SctpChunk): void {
		const body = chunk.body
		if (body.length < 12) {
			this._drop(1)
			return
		}

		const cumAck = u32(body, 0)
		const gapCount = u16(body, 8)
		const dupCount = u16(body, 10)
		if (12 + gapCount * 4 + dupCount * 4 > body.length) {
			this._drop(1)
			return
		}

		let progressed = false
		if (tsnDiff(cumAck, this._peerCumAck) > 0) {
			this._peerCumAck = cumAck
			progressed = true
		}

		for (const tsn of [...this._unacked.keys()]) {
			if (tsnDiff(tsn, cumAck) <= 0) {
				this._unacked.delete(tsn)
				progressed = true
			}
		}

		for (let i = 0; i < gapCount; i++) {
			const start = u16(body, 12 + i * 4)
			const end = u16(body, 14 + i * 4)
			for (let offset = start; offset <= end; offset++) {
				const tsn = (cumAck + offset) >>> 0
				if (this._unacked.delete(tsn)) {
					progressed = true
				}
			}
		}

		if (progressed) {
			this._rtoMs = SCTP_RTO_INITIAL_MS
		}

		this._pumpSendQueue()
	}

	private _scheduleRto(): void {
		if (this._rtoTimer) {
			return
		}

		this._rtoTimer = setTimeout(() => {
			this._rtoTimer = null
			if (this._sctpState !== 'established' || this._unacked.size === 0) {
				return
			}

			// Retransmite lo no confirmado (ventana ya limitada a 32),
			// salvo media vieja: reenviar audio de hace >300 ms hace que
			// el peer reproduzca el inicio repetido. STUN/control sí.
			for (const item of [...this._unacked.values()]) {
				const first = item.payload[0] ?? 0
				if ((first & 0xc0) !== 0 && Date.now() - item.sentAt > 300) {
					this._unacked.delete(item.tsn)
					continue
				}

				item.sentAt = Date.now()
				item.retransmitted = true
				this._sendSctp([
					{ type: SctpChunkType.Data, flags: item.flags, body: this._dataChunkBody(item.tsn, item.ssn, item.payload) }
				])
			}

			this._rtoMs = Math.min(SCTP_RTO_MAX_MS, this._rtoMs * 2)
			this._scheduleRto()
		}, this._rtoMs)
		this._rtoTimer.unref?.()
	}

	private _startHeartbeat(): void {
		if (this._heartbeatTimer) {
			clearInterval(this._heartbeatTimer)
		}

		this._heartbeatsMissed = 0
		this._heartbeatTimer = setInterval(() => {
			if (this._sctpState !== 'established') {
				return
			}

			this._heartbeatsMissed += 1
			if (this._heartbeatsMissed > HEARTBEAT_MAX_MISSED) {
				this._fail('sctp-heartbeat-timeout')
				return
			}

			const info = Buffer.alloc(16)
			info.writeBigUInt64BE(BigInt(Date.now()), 0)
			info.writeUInt32BE(this._heartbeatSeq++ >>> 0, 8)
			randomBytes(4).copy(info, 12)
			this._sendSctp([
				{ type: SctpChunkType.Heartbeat, flags: 0, body: buildSctpParameter(1, info).subarray(0, 4 + info.length) }
			])
		}, SCTP_HEARTBEAT_MS)
		this._heartbeatTimer.unref?.()
	}

	private _handleHeartbeat(chunk: SctpChunk): void {
		// HEARTBEAT lleva un parámetro Heartbeat Info (tipo 1); se devuelve
		// tal cual en HEARTBEAT-ACK.
		const params = parseSctpParameters(chunk.body, 0)
		const info = params?.find(param => param.type === 1)
		if (!info) {
			this._drop(1)
			return
		}

		this._sendSctp([
			{
				type: SctpChunkType.HeartbeatAck,
				flags: 0,
				body: buildSctpParameter(1, Buffer.from(info.value)).subarray(0, 4 + info.value.length)
			}
		])
	}

	private _handleHeartbeatAck(chunk: SctpChunk): void {
		const params = parseSctpParameters(chunk.body, 0)
		const info = params?.find(param => param.type === 1)
		if (!info || info.value.length < 8) {
			this._drop(1)
			return
		}

		this._heartbeatsMissed = 0
		const sentAt = Number(info.value.readBigUInt64BE(0))
		const rttMs = Date.now() - sentAt
		if (Number.isFinite(rttMs) && rttMs >= 0 && rttMs < 60000) {
			this._options.onRtt?.(Math.max(1, Math.round(rttMs)))
		}
	}

	private _handleForwardTsn(chunk: SctpChunk): void {
		if (chunk.body.length < 4) {
			this._drop(1)
			return
		}

		const newCum = u32(chunk.body, 0)
		if (tsnDiff(newCum, this._recvCumTsn) > 0) {
			this._recvCumTsn = newCum
			for (const tsn of [...this._recvAboveCum]) {
				if (tsnDiff(tsn, newCum) <= 0) {
					this._recvAboveCum.delete(tsn)
				}
			}
		}

		this._sendSack()
	}

	private _handleReconfig(chunk: SctpChunk): void {
		const params = parseSctpParameters(chunk.body, 0)
		if (!params) {
			this._drop(1)
			return
		}

		for (const param of params) {
			// Outgoing SSN Reset Request (13): responder éxito (16) para no
			// bloquear al par; nuestros streams no se resetean en la práctica.
			if (param.type === 13 && param.value.length >= 4) {
				const response = Buffer.alloc(8)
				param.value.copy(response, 0, 0, 4) // Re-configuration Request Sequence Number
				response.writeUInt32BE(1, 4) // Result: Success - Nothing to do
				this._sendSctp([
					{
						type: SctpChunkType.Reconfig,
						flags: 0,
						body: buildSctpParameter(16, response).subarray(0, 4 + response.length)
					}
				])
			}
		}
	}
}

export default ManualRelayConnection
