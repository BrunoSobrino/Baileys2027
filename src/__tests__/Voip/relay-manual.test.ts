import { createCipheriv, createHash, verify as cryptoVerify, X509Certificate } from 'node:crypto'
import {
	buildHandshakeMessage,
	buildSctpPacket,
	crc32c,
	createSelfSignedCertificate,
	dtlsAeadDecrypt,
	dtlsAeadEncrypt,
	dtlsPrf,
	encodeDtlsRecord,
	fingerprintMatches,
	type ManualDatagramTransport,
	ManualRelayConnection,
	nextStreamSequence,
	parseDtlsRecords,
	parseHandshakeMessages,
	parseSctpPacket,
	ReplayWindow,
	sha256Fingerprint,
	tsnDiff
} from '../../Voip/relay-manual'
import { getManualRelayPort, resolveRelayTransportMode } from '../../Voip/relay-transport'

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

describe('relay manual mode/port helpers', () => {
	it('defaults to auto (manual primary, wrtc fallback)', () => {
		expect(resolveRelayTransportMode(undefined)).toBe('auto')
		expect(resolveRelayTransportMode('auto')).toBe('auto')
		expect(resolveRelayTransportMode('manual')).toBe('manual')
		expect(resolveRelayTransportMode('wrtc')).toBe('wrtc')
		expect(resolveRelayTransportMode('otra-cosa')).toBe('auto')
	})

	it('maps the announced 3478 relay port to direct 3480', () => {
		expect(getManualRelayPort(3478)).toBe(3480)
		expect(getManualRelayPort(3480)).toBe(3480)
		expect(getManualRelayPort(12345)).toBe(12345)
	})
})

describe('DTLS PRF (RFC 5246)', () => {
	it('matches the published TLS 1.2 PRF test vector', () => {
		const secret = Buffer.from('9bbe436ba940f017b17652849a71db35', 'hex')
		const seed = Buffer.from('a0ba9f936cda311827a6f796ffd5198c', 'hex')
		const out = dtlsPrf(secret, 'test label', seed, 100)
		expect(out.toString('hex')).toBe(
			'e3f229ba727be17b8d122620557cd453c2aab21d07c3d495329b52d4e61edb5a6b301791e90d35c9c9a46b4e14baf9af0fa022f7077def17abfd3797c0564bab4fbc91666e9def9b97fce34f796789baa48082d122ee42c5a72e5a5110fff70187347b66'
		)
	})
})

describe('DTLS record layer', () => {
	it('encodes the 13-byte header exactly', () => {
		const record = encodeDtlsRecord(22, 0, 0x010203040506, Buffer.from([0xaa, 0xbb]))
		expect(record.toString('hex')).toBe('16fefd00000102030405060002aabb')
		const parsed = parseDtlsRecords(record)
		expect(parsed).toHaveLength(1)
		expect(parsed?.[0]).toMatchObject({ type: 22, epoch: 0, seq: 0x010203040506 })
		expect(parsed?.[0]?.fragment.toString('hex')).toBe('aabb')
	})

	it('parses several records from one datagram', () => {
		const datagram = Buffer.concat([
			encodeDtlsRecord(20, 0, 0, Buffer.from([1])),
			encodeDtlsRecord(22, 1, 7, Buffer.from([1, 2, 3]))
		])
		const parsed = parseDtlsRecords(datagram)
		expect(parsed?.map(record => record.type)).toEqual([20, 22])
		expect(parsed?.[1]?.seq).toBe(7)
	})

	it('rejects every truncation without throwing', () => {
		const datagram = encodeDtlsRecord(23, 1, 42, Buffer.alloc(64, 0x5a))
		for (let length = 0; length < datagram.length; length++) {
			expect(() => parseDtlsRecords(datagram.subarray(0, length))).not.toThrow()
			expect(parseDtlsRecords(datagram.subarray(0, length))).toBeNull()
		}

		expect(parseDtlsRecords(Buffer.alloc(0))).toBeNull()
		expect(parseDtlsRecords(Buffer.from([99, 0xfe, 0xfd, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull()
	})
})

describe('DTLS AEAD AES-128-GCM (RFC 5288)', () => {
	const key = Buffer.from(Array.from({ length: 16 }, (_, i) => i))
	const iv = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd])

	it('uses explicit nonce = epoch||seq and AAD = epoch||seq||type||version||length', () => {
		const epoch = 1
		const seq = 0x010203040506
		const plaintext = Buffer.from('hello relay')
		const explicit = Buffer.alloc(8)
		explicit.writeUInt16BE(epoch, 0)
		explicit.writeUIntBE(seq, 2, 6)
		const nonce = Buffer.concat([iv, explicit])
		const aad = Buffer.alloc(13)
		explicit.copy(aad, 0)
		aad[8] = 23
		aad.writeUInt16BE(0xfefd, 9)
		aad.writeUInt16BE(plaintext.length, 11)
		const cipher = createCipheriv('aes-128-gcm', key, nonce)
		cipher.setAAD(aad)
		const expected = Buffer.concat([explicit, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])

		const encrypted = dtlsAeadEncrypt(key, iv, epoch, seq, 23, plaintext)
		expect(encrypted.equals(expected)).toBe(true)
		expect(dtlsAeadDecrypt(key, iv, epoch, seq, 23, encrypted)?.toString()).toBe('hello relay')
	})

	it('decrypts a server Finished whose explicit nonce is not epoch||seq', () => {
		// Captura independiente con claves conocidas: key block y
		// verify_data derivados como RFC 5246, cifrado con crypto directo
		// y nonce explícito arbitrario (el relay no usa epoch||seq).
		const masterSecret = Buffer.from(Array.from({ length: 48 }, (_, i) => 0xa0 + i))
		const clientRandom = Buffer.alloc(32, 0x11)
		const serverRandom = Buffer.alloc(32, 0x22)
		const keyBlock = dtlsPrf(masterSecret, 'key expansion', Buffer.concat([serverRandom, clientRandom]), 40)
		const serverWriteKey = keyBlock.subarray(16, 32)
		const serverWriteIv = keyBlock.subarray(36, 40)
		const transcriptHash = createHash('sha256').update('transcript').digest()
		const verifyData = dtlsPrf(masterSecret, 'server finished', transcriptHash, 12)
		const finished = buildHandshakeMessage(20, 5, verifyData)

		const epoch = 1
		const seq = 0
		const explicit = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04])
		const aad = Buffer.alloc(13)
		aad.writeUInt16BE(epoch, 0)
		aad.writeUIntBE(seq, 2, 6)
		aad[8] = 22
		aad.writeUInt16BE(0xfefd, 9)
		aad.writeUInt16BE(finished.length, 11)
		const cipher = createCipheriv('aes-128-gcm', serverWriteKey, Buffer.concat([serverWriteIv, explicit]))
		cipher.setAAD(aad)
		const fragment = Buffer.concat([explicit, cipher.update(finished), cipher.final(), cipher.getAuthTag()])

		const plaintext = dtlsAeadDecrypt(serverWriteKey, serverWriteIv, epoch, seq, 22, fragment)
		expect(plaintext?.equals(finished)).toBe(true)
		// La clave de escritura del cliente no debe descifrarlo.
		expect(dtlsAeadDecrypt(keyBlock.subarray(0, 16), keyBlock.subarray(32, 36), epoch, seq, 22, fragment)).toBeNull()
	})

	it('rejects tampered ciphertext, wrong seq and truncations', () => {
		const encrypted = dtlsAeadEncrypt(key, iv, 1, 5, 23, Buffer.from('payload'))
		const tampered = Buffer.from(encrypted)
		tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff
		expect(dtlsAeadDecrypt(key, iv, 1, 5, 23, tampered)).toBeNull()
		expect(dtlsAeadDecrypt(key, iv, 1, 6, 23, encrypted)).toBeNull()
		expect(dtlsAeadDecrypt(key, iv, 1, 5, 22, encrypted)).toBeNull()
		for (let length = 0; length < encrypted.length; length++) {
			expect(() => dtlsAeadDecrypt(key, iv, 1, 5, 23, encrypted.subarray(0, length))).not.toThrow()
			expect(dtlsAeadDecrypt(key, iv, 1, 5, 23, encrypted.subarray(0, length))).toBeNull()
		}
	})
})

describe('DTLS anti-replay window', () => {
	it('accepts out-of-order inside the window and rejects duplicates', () => {
		const window = new ReplayWindow(64)
		expect(window.accept(10)).toBe(true)
		expect(window.accept(12)).toBe(true)
		expect(window.accept(11)).toBe(true)
		expect(window.accept(11)).toBe(false)
		expect(window.accept(10)).toBe(false)
		expect(window.accept(13)).toBe(true)
	})

	it('rejects sequences older than the window, even after a jump', () => {
		const window = new ReplayWindow(64)
		expect(window.accept(100)).toBe(true)
		expect(window.accept(37)).toBe(true)
		expect(window.accept(36)).toBe(false)
		expect(window.accept(1000)).toBe(true)
		expect(window.accept(100)).toBe(false)
		expect(window.accept(937)).toBe(true)
		expect(window.accept(936)).toBe(false)
	})

	it('check does not mark until commit (auth failure keeps the slot)', () => {
		const window = new ReplayWindow(64)
		expect(window.check(5)).toBe(true)
		expect(window.check(5)).toBe(true)
		window.commit(5)
		expect(window.check(5)).toBe(false)
	})
})

describe('handshake message parser', () => {
	it('round-trips and rejects truncations without throwing', () => {
		const message = buildHandshakeMessage(1, 3, Buffer.alloc(40, 0x11))
		const parsed = parseHandshakeMessages(message)
		expect(parsed?.[0]).toMatchObject({ type: 1, seq: 3, totalLength: 40 })
		for (let length = 1; length < message.length; length++) {
			expect(() => parseHandshakeMessages(message.subarray(0, length))).not.toThrow()
			expect(parseHandshakeMessages(message.subarray(0, length))).toBeNull()
		}
	})
})

describe('self-signed ECDSA certificate', () => {
	it('is a parseable P-256 cert whose fingerprint verifies', () => {
		const { certDer, publicKey } = createSelfSignedCertificate()
		const cert = new X509Certificate(certDer)
		expect(cert.publicKey.asymmetricKeyType).toBe('ec')
		expect(cert.verify(publicKey)).toBe(true)
		const fingerprint = sha256Fingerprint(certDer)
		expect(fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
		expect(fingerprintMatches(certDer, fingerprint)).toBe(true)
		expect(fingerprintMatches(certDer, fingerprint.replace(/^../, '00'))).toBe(false)
		expect(fingerprintMatches(certDer, 'no-es-una-huella')).toBe(false)
	})

	it('generates a fresh certificate per call', () => {
		const a = createSelfSignedCertificate()
		const b = createSelfSignedCertificate()
		expect(a.certDer.equals(b.certDer)).toBe(false)
	})
})

describe('SCTP packet layer (RFC 4960)', () => {
	it('CRC32C matches the standard check value', () => {
		expect(crc32c(Buffer.from('123456789'))).toBe(0xe3069283)
		expect(crc32c(Buffer.alloc(0))).toBe(0)
	})

	it('builds and parses packets with padding and checksum', () => {
		const packet = buildSctpPacket(5000, 5000, 0xdeadbeef, [
			{ type: 0, flags: 0x07, body: Buffer.from([1, 2, 3]) },
			{ type: 3, flags: 0, body: Buffer.alloc(12) }
		])
		const parsed = parseSctpPacket(packet)
		expect(parsed).toMatchObject({ srcPort: 5000, dstPort: 5000, vtag: 0xdeadbeef })
		expect(parsed?.chunks.map(chunk => chunk.type)).toEqual([0, 3])
		expect(parsed?.chunks[0]?.body.toString('hex')).toBe('010203')
	})

	it('rejects tampered and truncated packets without throwing', () => {
		const packet = buildSctpPacket(5000, 5000, 1234, [{ type: 0, flags: 0x07, body: Buffer.alloc(32, 0x42) }])
		const tampered = Buffer.from(packet)
		tampered[20] = (tampered[20] ?? 0) ^ 0xff
		expect(parseSctpPacket(tampered)).toBeNull()
		for (let length = 0; length < packet.length; length++) {
			expect(() => parseSctpPacket(packet.subarray(0, length))).not.toThrow()
			expect(parseSctpPacket(packet.subarray(0, length))).toBeNull()
		}
	})

	it('TSN serial arithmetic and stream sequence wrap', () => {
		expect(tsnDiff(0, 0xffffffff)).toBe(1)
		expect(tsnDiff(0xffffffff, 0)).toBe(-1)
		expect(tsnDiff(10, 3)).toBe(7)
		expect(nextStreamSequence(0)).toBe(1)
		expect(nextStreamSequence(0xffff)).toBe(0)
	})
})

// ---------------------------------------------------------------------------
// Loopback DTLS+SCTP propio (cliente y servidor) sobre transporte en memoria
// ---------------------------------------------------------------------------

type DatagramHandler = (datagram: Buffer, host: string, port: number) => void

const makeTransportPair = (
	duplicate = false
): {
	client: ManualDatagramTransport
	server: ManualDatagramTransport
	handlers: Record<number, DatagramHandler | null>
} => {
	const handlers: Record<number, DatagramHandler | null> = { 5001: null, 5002: null }
	const make = (localPort: number): ManualDatagramTransport => ({
		send: (datagram, _host, port) => {
			const deliver = (): void => handlers[port]?.(Buffer.from(datagram), '127.0.0.1', localPort)
			setImmediate(deliver)
			if (duplicate) {
				setImmediate(deliver)
			}
		},
		close: () => {},
		localPort: () => localPort,
		setMessageHandler: handler => {
			handlers[localPort] = handler
		}
	})
	return { client: make(5001), server: make(5002), handlers }
}

const makeLoopbackPair = (
	duplicate = false,
	clientFingerprint: string | null = null
): {
	client: ManualRelayConnection
	server: ManualRelayConnection
	receivedByClient: Buffer[]
	receivedByServer: Buffer[]
	stunByServer: Buffer[]
	handlers: Record<number, DatagramHandler | null>
} => {
	const pair = makeTransportPair(duplicate)
	const receivedByClient: Buffer[] = []
	const receivedByServer: Buffer[] = []
	const stunByServer: Buffer[] = []
	const server = new ManualRelayConnection({
		host: '127.0.0.1',
		port: 5001,
		role: 'server',
		expectedFingerprint: null,
		handshakeTimeoutMs: 8000,
		datagramTransport: pair.server,
		onMessage: data => receivedByServer.push(Buffer.from(data)),
		onStunMessage: data => stunByServer.push(Buffer.from(data))
	})
	const client = new ManualRelayConnection({
		host: '127.0.0.1',
		port: 5002,
		role: 'client',
		expectedFingerprint: clientFingerprint,
		handshakeTimeoutMs: 8000,
		datagramTransport: pair.client,
		onMessage: data => receivedByClient.push(Buffer.from(data))
	})
	return { client, server, receivedByClient, receivedByServer, stunByServer, handlers: pair.handlers }
}

describe('manual relay loopback (DTLS client + server, SCTP)', () => {
	it('opens, buffers early packets and delivers both ways', async () => {
		const { client, server, receivedByClient, receivedByServer } = makeLoopbackPair()
		client.send(Buffer.from('early-hello'))
		await Promise.all([server.connect(), client.connect()])
		expect(client.state).toBe('open')
		expect(server.state).toBe('open')
		expect(client.peerFingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
		expect(server.peerFingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)

		client.send(Buffer.from('ping'))
		server.send(Buffer.from('pong'))
		await wait(200)
		expect(receivedByServer.map(data => data.toString())).toEqual(['early-hello', 'ping'])
		expect(receivedByClient.map(data => data.toString())).toEqual(['pong'])
		expect(client.getStats()).toMatchObject({ sentPackets: 2, receivedPackets: 1, open: true })
		expect(server.getStats()).toMatchObject({ sentPackets: 1, receivedPackets: 2, open: true })
		client.close()
		server.close()
	})

	it('fragments big payloads and respects the 32 DATA window', async () => {
		const { client, server, receivedByServer } = makeLoopbackPair()
		await Promise.all([server.connect(), client.connect()])
		client.send(Buffer.alloc(5000, 0x61))
		for (let i = 0; i < 40; i++) {
			client.send(Buffer.from(`bulk-${i}`))
		}

		await wait(500)
		expect(receivedByServer).toHaveLength(41)
		expect(receivedByServer[0]?.length).toBe(5000)
		expect(new Set(receivedByServer.map(data => data.toString())).size).toBe(41)
		client.close()
		server.close()
	})

	it('dedups everything when every datagram is duplicated', async () => {
		const { client, server, receivedByClient, receivedByServer } = makeLoopbackPair(true)
		client.send(Buffer.from('early-hello'))
		await Promise.all([server.connect(), client.connect()])
		client.send(Buffer.from('ping'))
		server.send(Buffer.from('pong'))
		await wait(300)
		expect(receivedByServer.map(data => data.toString())).toEqual(['early-hello', 'ping'])
		expect(receivedByClient.map(data => data.toString())).toEqual(['pong'])
		client.close()
		server.close()
	})

	it('delivers raw STUN to the WASM callback and drops wrong sources', async () => {
		const { client, server, stunByServer, handlers } = makeLoopbackPair()
		await Promise.all([server.connect(), client.connect()])
		const stun = Buffer.alloc(20)
		stun.writeUInt32BE(0x2112a442, 4)
		handlers[5002]?.(stun, '127.0.0.1', 5001)
		handlers[5002]?.(stun, '127.0.0.1', 9999)
		handlers[5002]?.(Buffer.from([1, 2, 3]), '127.0.0.1', 5001)
		await wait(100)
		expect(stunByServer).toHaveLength(1)
		expect(server.getStats().droppedPackets).toBeGreaterThanOrEqual(2)
		client.close()
		server.close()
	})

	it('fails visible on relay fingerprint mismatch', async () => {
		const wrong = Array.from({ length: 32 }, () => '00').join(':')
		const { client, server } = makeLoopbackPair(false, wrong)
		const serverConnect = server.connect()
		serverConnect.catch(() => {})
		await expect(client.connect()).rejects.toMatchObject({ code: 'fingerprint-mismatch' })
		expect(client.state).toBe('failed')
		client.close()
		server.close()
	})

	it('signs CertificateVerify over the handshake messages, not their hash (RFC 5246)', async () => {
		// Verificación independiente estilo relay: reconstruir el transcript
		// desde el cable y comprobar la firma como lo haría un par real.
		// Firmar el hash ya calculado (doble hash) pasaba el loopback propio
		// pero el relay respondía alert 51 decrypt_error en vivo.
		const handlers: Record<number, DatagramHandler | null> = { 5001: null, 5002: null }
		const wire: Buffer[] = []
		const make = (localPort: number): ManualDatagramTransport => ({
			send: (datagram, _host, port) => {
				wire.push(Buffer.from(datagram))
				setImmediate(() => handlers[port]?.(Buffer.from(datagram), '127.0.0.1', localPort))
			},
			close: () => {},
			localPort: () => localPort,
			setMessageHandler: handler => {
				handlers[localPort] = handler
			}
		})
		const server = new ManualRelayConnection({
			host: '127.0.0.1',
			port: 5001,
			role: 'server',
			expectedFingerprint: null,
			handshakeTimeoutMs: 8000,
			datagramTransport: make(5002),
			onMessage: () => {}
		})
		const client = new ManualRelayConnection({
			host: '127.0.0.1',
			port: 5002,
			role: 'client',
			expectedFingerprint: null,
			handshakeTimeoutMs: 8000,
			datagramTransport: make(5001),
			onMessage: () => {}
		})
		await Promise.all([server.connect(), client.connect()])
		client.close()
		server.close()

		const messages = wire.flatMap(datagram =>
			(parseDtlsRecords(datagram) ?? [])
				.filter(record => record.type === 22 && record.epoch === 0)
				.flatMap(record => parseHandshakeMessages(record.fragment) ?? [])
		)
		const cvIndex = messages.findIndex(message => message.type === 15)
		expect(cvIndex).toBeGreaterThan(0)
		const cv = messages[cvIndex]!
		const clientCert = messages
			.slice(0, cvIndex)
			.filter(message => message.type === 11)
			.at(-1)!
		const certLength = clientCert.body.readUIntBE(3, 3)
		const publicKey = new X509Certificate(clientCert.body.subarray(6, 6 + certLength)).publicKey
		const signature = cv.body.subarray(4, 4 + cv.body.readUInt16BE(2))
		const transcript = Buffer.concat(messages.slice(0, cvIndex).map(message => message.normalized))
		expect(cryptoVerify('sha256', transcript, { key: publicKey, dsaEncoding: 'der' }, signature)).toBe(true)
	})

	it('fails visible on handshake timeout against a silent peer', async () => {
		const silent: ManualDatagramTransport = {
			send: () => {},
			close: () => {},
			localPort: () => 5001,
			setMessageHandler: () => {}
		}
		const logs: unknown[][] = []
		const client = new ManualRelayConnection({
			host: '127.0.0.1',
			port: 5002,
			role: 'client',
			expectedFingerprint: null,
			handshakeTimeoutMs: 1000,
			datagramTransport: silent,
			logger: (...args: unknown[]) => logs.push(args),
			onMessage: () => {}
		})
		await expect(client.connect()).rejects.toMatchObject({ code: 'handshake-timeout' })
		expect(client.state).toBe('failed')
		const diag = logs.find(args => args[0] === '[MANUAL RELAY DIAG]')?.[1] as Record<string, unknown>
		expect(diag).toMatchObject({
			code: 'handshake-timeout',
			stage: 'client-hello',
			datagramsIn: 0,
			ccsIn: 0,
			finishedIn: 0
		})
	})
})

describe('manual relay ClientHello and alert', () => {
	it('offers only supported_groups and signature_algorithms', async () => {
		const sent: Buffer[] = []
		const transport: ManualDatagramTransport = {
			send: datagram => sent.push(Buffer.from(datagram)),
			close: () => {},
			localPort: () => 5001,
			setMessageHandler: () => {}
		}
		const client = new ManualRelayConnection({
			host: '127.0.0.1',
			port: 5002,
			role: 'client',
			expectedFingerprint: null,
			handshakeTimeoutMs: 1000,
			datagramTransport: transport,
			onMessage: () => {}
		})
		const connecting = client.connect()
		connecting.catch(() => {})
		await wait(50)
		const records = parseDtlsRecords(sent[0] ?? Buffer.alloc(0))
		const messages = parseHandshakeMessages(records?.[0]?.fragment ?? Buffer.alloc(0))
		const body = messages?.[0]?.body ?? Buffer.alloc(0)
		// version(2) random(32) session_id(1+0) cookie(1+0) suites(2+2)
		// compression(1+1) extensions(2+...)
		const extensionsLength = body.readUInt16BE(42)
		const extensionTypes: number[] = []
		let cursor = 44
		while (cursor < 44 + extensionsLength) {
			extensionTypes.push(body.readUInt16BE(cursor))
			cursor += 4 + body.readUInt16BE(cursor + 2)
		}

		expect(extensionTypes).toEqual([0x000a, 0x000d])
		client.close()
		await expect(connecting).rejects.toMatchObject({ code: 'closed' })
	})

	it('fails with the alert description in the masked code', async () => {
		const captured: { handler: ((data: Buffer, host: string, port: number) => void) | null } = { handler: null }
		const transport: ManualDatagramTransport = {
			send: () => {},
			close: () => {},
			localPort: () => 5001,
			setMessageHandler: next => {
				captured.handler = next
			}
		}
		const logs: unknown[][] = []
		const client = new ManualRelayConnection({
			host: '127.0.0.1',
			port: 5002,
			role: 'client',
			expectedFingerprint: null,
			handshakeTimeoutMs: 5000,
			datagramTransport: transport,
			onMessage: () => {},
			logger: (...args: unknown[]) => logs.push(args)
		})
		const connecting = client.connect()
		await wait(50)
		// Alert fatal handshake_failure (40), epoch 0.
		captured.handler?.(encodeDtlsRecord(21, 0, 0, Buffer.from([2, 40])), '127.0.0.1', 5002)
		await expect(connecting).rejects.toMatchObject({ code: 'dtls-alert-40' })
		expect(logs).toContainEqual([
			'[MANUAL RELAY ALERT]',
			{ level: 2, description: 40, state: 'dtls-handshake', role: 'client', stage: 'client-hello' }
		])
	})

	it('resets message_seq after HelloVerifyRequest and echoes the cookie', async () => {
		const sent: Buffer[] = []
		const captured: { handler: ((data: Buffer, host: string, port: number) => void) | null } = { handler: null }
		const transport: ManualDatagramTransport = {
			send: datagram => sent.push(Buffer.from(datagram)),
			close: () => {},
			localPort: () => 5001,
			setMessageHandler: next => {
				captured.handler = next
			}
		}
		const client = new ManualRelayConnection({
			host: '127.0.0.1',
			port: 5002,
			role: 'client',
			expectedFingerprint: null,
			handshakeTimeoutMs: 5000,
			datagramTransport: transport,
			onMessage: () => {}
		})
		const connecting = client.connect()
		connecting.catch(() => {})
		await wait(50)
		const cookie = Buffer.from([0xaa, 0xbb, 0xcc])
		const hvrBody = Buffer.concat([Buffer.from([0xfe, 0xfd, cookie.length]), cookie])
		captured.handler?.(encodeDtlsRecord(22, 0, 0, buildHandshakeMessage(3, 0, hvrBody)), '127.0.0.1', 5002)
		await wait(50)
		expect(sent.length).toBeGreaterThanOrEqual(2)
		const second = parseHandshakeMessages(
			parseDtlsRecords(sent[1] ?? Buffer.alloc(0))?.[0]?.fragment ?? Buffer.alloc(0)
		)
		expect(second?.[0]?.seq).toBe(0)
		// cookie tras version(2)+random(32)+session_id(1)
		expect(second?.[0]?.body[35]).toBe(cookie.length)
		expect(second?.[0]?.body.subarray(36, 36 + cookie.length)).toEqual(cookie)
		client.close()
		await expect(connecting).rejects.toMatchObject({ code: 'closed' })
	})
})
