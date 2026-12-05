/**
 * src/Utils/bot-signature.ts
 *
 * Verificación de firmas de bot de WhatsApp (caso de uso WA_BOT_MSG).
 *
 * Portado a TypeScript desde el archivo JavaScript ESM de Elaina
 * `src/MessageBuilder/bot-signature.js` (123 líneas, SHA de blob GitHub
 * `5ec9fef8edea6a59b982d6aaa387bb19b8e3d`). Solo se portó la verificación de
 * firmas; no se copió ninguna marca ni nombre del origen.
 *
 * Elaina Baileys maintained distribution. Upstream notices and license are
 * preserved in LICENSE and NOTICE.md.
 *
 * NOTA: el certificado raíz embebido abajo (`BOT_SIGNATURE_ROOT_CERTIFICATE`)
 * es el certificado PÚBLICO de Meta ("Meta WA Feature Root CA"), no una
 * credencial ni un secreto. Es la clave pública que permite verificar que
 * una respuesta rica de bot fue firmada por Meta; cualquiera puede
 * descargarlo y no sirve para firmar nada.
 *
 * Sin dependencias externas: solo `node:crypto` (built-in).
 */

import { verify as cryptoVerify, X509Certificate } from 'node:crypto'

export const BOT_SIGNATURE_VERSION = '1'
export const BOT_SIGNATURE_USE_CASE_WA_BOT_MSG = 1
export const BOT_SIGNATURE_ROOT_VERSION = '2025-10'

/** Certificado raíz público de Meta ("Meta WA Feature Root CA", EC P-256). Válido 2025-09-04 → 2065-09-04. Copiado exacto del original. */
export const BOT_SIGNATURE_ROOT_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIC7TCCApOgAwIBAgIUAtu5QuxmVhfGT8LPkjfm40mSl0AwCgYIKoZIzj0EAwIw
dzEgMB4GA1UEAwwXTWV0YSBXQSBGZWF0dXJlIFJvb3QgQ0ExCzAJBgNVBAYTAlVT
MRMwEQYDVQQIDApDYWxpZm9ybmlhMRMwEQYDVQQHDApNZW5sbyBQYXJrMRwwGgYD
VQQKDBNNZXRhIFBsYXRmb3JtcyBJbmMuMCAXDTI1MDkwNDE3MzEyNFoYDzIwNjUw
OTA0MTczMTI0WjB3MSAwHgYDVQQDDBdNZXRhIFdBIEZlYXR1cmUgUm9vdCBDQTEL
MAkGA1UEBhMCVVMxEzARBgNVBAgMCkNhbGlmb3JuaWExEzARBgNVBAcMCk1lbmxv
IFBhcmsxHDAaBgNVBAoME01ldGEgUGxhdGZvcm1zIEluYy4wWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAAT60blw90ebreMkw8+Wpcs0ETAkr1VQjoZoyi7PSSQbsoiP
qYRnzfRrR+xiahaXbYU83qXiTHjVUiOU9wDxI83qo4H6MIH3MA8GA1UdEwEB/wQF
MAMBAf8wHQYDVR0OBBYEFNO7KMTVSYUxkL6VS3LyWJw7m76zMIG0BgNVHSMEgaww
gamAFNO7KMTVSYUxkL6VS3LyWJw7m76zoXukeTB3MSAwHgYDVQQDDBdNZXRhIFdB
IEZlYXR1cmUgUm9vdCBDQTELMAkGA1UEBhMCVVMxEzARBgNVBAgMCkNhbGlmb3Ju
aWExEzARBgNVBAcMCk1lbmxvIFBhcmsxHDAaBgNVBAoME01ldGEgUGxhdGZvcm1z
IEluYy6CFALbuULsZlYXxk/Cz5I35uNJkpdAMA4GA1UdDwEB/wQEAwIBhjAKBggq
hkjOPQQDAgNIADBFAiAINhjk9DbP416vx/WjqdUfexgic08aQsxnpDDsNE5M0gIh
ANorq7KwCQVMtS2or5uKJAQsx1FxCHyDafq2GCk9t0AN
-----END CERTIFICATE-----`

/** Prueba de firma WA_BOT_MSG tal como llega en el mensaje. */
export interface BotSignatureProof {
	/** Versión del esquema de firma (se espera 1). */
	version: number | string
	/** Firma ECDSA sobre el payload construido. */
	signature: Uint8Array
	/** Cadena de certificados DER, de la hoja a la raíz. */
	certificateChain: Uint8Array[]
}

export type BotSignatureVerificationResult = { status: 'passed' } | { status: 'failed'; reason: string }

let rootCertificate: X509Certificate | null = null

/** Carga y cachea el certificado raíz como `X509Certificate`. */
export const loadBotSignatureRoot = (): X509Certificate => {
	if (!rootCertificate) {
		rootCertificate = new X509Certificate(BOT_SIGNATURE_ROOT_CERTIFICATE)
	}

	return rootCertificate
}

export interface ConstructSignaturePayloadOptions {
	/** FBID del bot (parte del JID antes de `@`). */
	botFbid: string | number
	/** Digest/bytes de la respuesta unificada que se firmó. */
	messageDigest: Uint8Array
	version?: string
}

/** Concatena `versión + botFbid + digest`: el payload que se firmó. */
export const constructSignaturePayload = ({
	botFbid,
	messageDigest,
	version = BOT_SIGNATURE_VERSION
}: ConstructSignaturePayloadOptions): Buffer =>
	Buffer.concat([Buffer.from(version, 'utf8'), Buffer.from(String(botFbid), 'utf8'), Buffer.from(messageDigest)])

/** Dice si la cadena de certificados (DER) parsea entera. */
export const isParsableCertificateChain = (chain: unknown): boolean => {
	if (!Array.isArray(chain) || !chain.length) {
		return false
	}

	try {
		for (const entry of chain) {
			new X509Certificate(Buffer.from(entry as Uint8Array))
		}

		return true
	} catch {
		return false
	}
}

const failed = (reason: string): BotSignatureVerificationResult => ({ status: 'failed', reason })

const validAt = (certificate: X509Certificate, at: number): boolean => {
	const from = Date.parse(certificate.validFrom)
	const to = Date.parse(certificate.validTo)
	return Number.isFinite(from) && Number.isFinite(to) && at >= from && at <= to
}

export interface VerifyBotSignatureOptions {
	/** JID del bot (`<fbid>@bot`); el fbid forma parte del payload firmado. */
	botJid?: string
	/** Bytes de la respuesta unificada que se verifican. */
	unifiedResponseBytes?: Uint8Array
	proof?: BotSignatureProof
	/** Instante de referencia (ms desde epoch); por defecto `Date.now()`. */
	at?: number
	/** Certificado raíz de confianza; por defecto el raíz público de Meta. */
	root?: X509Certificate
}

/**
 * Verifica la cadena de certificados (vigencia + emisor) y la firma ECDSA
 * sobre el payload. Devuelve `{ status: 'passed' }` o
 * `{ status: 'failed', reason }`.
 */
export const verifyBotSignature = ({
	botJid,
	unifiedResponseBytes,
	proof,
	at = Date.now(),
	root = loadBotSignatureRoot()
}: VerifyBotSignatureOptions = {}): BotSignatureVerificationResult => {
	if (!proof) {
		return failed('no WA_BOT_MSG proof')
	}

	if (Number(proof.version) !== 1) {
		return failed(`unsupported signature version ${proof.version}`)
	}

	if (!proof.signature?.length) {
		return failed('proof carries no signature')
	}

	if (!proof.certificateChain?.length) {
		return failed('empty certificate chain')
	}

	if (!unifiedResponseBytes?.length) {
		return failed('no unified response bytes to verify')
	}

	const botFbid = String(botJid ?? '').split('@')[0]
	if (!botFbid) {
		return failed('no bot jid, the fbid is part of the signed payload')
	}

	let chain: X509Certificate[]
	try {
		chain = proof.certificateChain.map(entry => new X509Certificate(Buffer.from(entry)))
	} catch (error) {
		return failed(`certificate did not parse: ${(error as Error).message}`)
	}

	const [leaf] = chain
	if (!leaf) {
		return failed('empty certificate chain')
	}

	if (!validAt(leaf, at)) {
		return failed('leaf certificate is outside its validity window')
	}

	const full = [...chain, root]
	for (let index = 0; index < full.length - 1; index += 1) {
		const subject = full[index]
		const issuer = full[index + 1]
		if (!subject || !issuer) {
			return failed(`chain broken at position ${index}`)
		}

		if (!validAt(issuer, at)) {
			return failed(`issuer at position ${index + 1} is outside its validity window`)
		}

		let ok = false
		try {
			ok = subject.verify(issuer.publicKey)
		} catch (error) {
			return failed(`chain verification threw at position ${index}: ${(error as Error).message}`)
		}

		if (!ok) {
			return failed(`chain broken at position ${index}`)
		}
	}

	const payload = constructSignaturePayload({ botFbid, messageDigest: unifiedResponseBytes })
	let ok = false
	try {
		ok = cryptoVerify(null, payload, leaf.publicKey, Buffer.from(proof.signature))
	} catch (error) {
		return failed(`signature verification threw: ${(error as Error).message}`)
	}

	return ok ? { status: 'passed' } : failed('signature does not match the unified response bytes')
}
