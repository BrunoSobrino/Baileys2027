/**
 * SessionGuard: integridad del estado de auth y sanación acotada de
 * claves Signal corruptas/desincronizadas.
 *
 * Idea adaptada del SessionGuard de Marimo (habNoir/marimo), reimplementada
 * limpia para nuestro auth de un solo archivo:
 * - Validación de credenciales antes de persistir: nunca sobrescribir una
 *   sesión registrada con creds vacías/sin registrar (anti-clobber de login).
 * - Cuarentena de entradas corruptas al cargar (solo la entrada dañada,
 *   nunca el login completo si se puede evitar).
 * - Contador de fallos de descifrado con umbral + cooldown para resetear
 *   solo la sender-key exacta de un autor/grupo tras fallos repetidos,
 *   sin tocar credenciales ni sesiones ajenas.
 *
 * Nada de aquí loguea JIDs ni contenido: los eventos llevan solo tipo y
 * conteos.
 */

export type SessionGuardEvent =
	| { type: 'recovered-from-backup' }
	| { type: 'quarantined-corrupt-file' }
	| { type: 'quarantined-entries'; count: number }
	| { type: 'creds-recovered-from-backup' }
	| { type: 'persist-refused-clobber' }
	| { type: 'sender-key-healed' }

export type SessionGuardOptions = {
	/** Recibe eventos del guard (sin identidades). */
	onEvent?: (event: SessionGuardEvent) => void
	/** Desactiva el respaldo .bak (por defecto activo). */
	backup?: boolean
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value) && !Buffer.isBuffer(value)

const isKeyPairLike = (value: unknown): boolean => {
	if (!isPlainObject(value)) {
		return false
	}

	const { private: priv, public: pub } = value as { private?: unknown; public?: unknown }
	const isBytes = (v: unknown) => Buffer.isBuffer(v) || v instanceof Uint8Array
	return isBytes(priv) && isBytes(pub)
}

/**
 * ¿Las creds tienen la forma mínima para conectar? No exige `registered`:
 * unas creds recién inicializadas (pre-QR) también son válidas. Lo que se
 * rechaza es basura: no-objeto, sin noiseKey/signedIdentityKey utilizables
 * o sin registrationId numérico.
 */
export const isCredsUsable = (creds: unknown): boolean => {
	if (!isPlainObject(creds)) {
		return false
	}

	return (
		isKeyPairLike(creds.noiseKey) &&
		isKeyPairLike(creds.signedIdentityKey) &&
		typeof creds.registrationId === 'number' &&
		Number.isFinite(creds.registrationId)
	)
}

/** ¿Las creds representan una sesión ya vinculada? */
export const isCredsRegistered = (creds: unknown): boolean => {
	if (!isPlainObject(creds)) {
		return false
	}

	const me = creds.me as { id?: unknown } | undefined
	return creds.registered === true || typeof me?.id === 'string'
}

/**
 * Categorías de claves Signal cuyo valor debe ser objeto/Buffer. Un valor
 * primitivo (string/number/boolean) en estas claves es corrupción: esa
 * entrada se pone en cuarentena y el resto de la sesión sobrevive.
 * `lid-mapping`/`device-list`/`tctoken` guardan objetos; se incluyen por
 * la misma razón. Las claves desconocidas no se tocan (compatibilidad).
 */
const OBJECT_VALUE_PREFIXES = [
	'session',
	'sender-key',
	'pre-key',
	'signed-pre-key',
	'app-state-sync-key',
	'app-state-sync-version',
	'identity-key',
	'lid-mapping',
	'device-list',
	'tctoken',
	'username-mapping'
]

export type AuthDataValidation = {
	/** Datos limpios, sin las entradas en cuarentena. */
	data: Record<string, unknown>
	/** Claves retiradas por corruptas (solo nombres de categoría, sin ids). */
	quarantined: string[]
	/** true si las creds presentes no eran utilizables y se retiraron. */
	credsQuarantined: boolean
}

/**
 * Valida el objeto completo del archivo de auth. Retira entradas corruptas
 * de forma quirúrgica; nunca descarta todo el archivo por una entrada mala.
 */
export const validateAuthData = (raw: unknown): AuthDataValidation => {
	if (!isPlainObject(raw)) {
		return { data: {}, quarantined: ['<root>'], credsQuarantined: false }
	}

	const data: Record<string, unknown> = {}
	const quarantined: string[] = []
	let credsQuarantined = false

	for (const [key, value] of Object.entries(raw)) {
		if (key === 'creds') {
			if (isCredsUsable(value)) {
				data[key] = value
			} else {
				credsQuarantined = true
				quarantined.push('creds')
			}

			continue
		}

		if (value === null || value === undefined) {
			quarantined.push(key.split('-')[0] || key)
			continue
		}

		const prefix = OBJECT_VALUE_PREFIXES.find(p => key.startsWith(p))
		if (prefix && !isPlainObject(value) && !Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
			quarantined.push(prefix)
			continue
		}

		data[key] = value
	}

	return { data, quarantined, credsQuarantined }
}

/**
 * Contador de fallos de descifrado por clave exacta (grupo+autor) con
 * umbral en ventana y cooldown tras sanar. Evita resetear una sender-key
 * por un solo mensaje dañado o suplantado, y evita bucles de reseteo.
 */
export class DecryptFailureGuard {
	private failures = new Map<string, number[]>()
	private healedAt = new Map<string, number>()

	constructor(
		private threshold = 2,
		private windowMs = 2 * 60 * 1000,
		private cooldownMs = 90 * 1000,
		private maxEntries = 500
	) {}

	/** Registra un fallo; devuelve true si toca sanar (resetear la clave). */
	recordFailure(key: string, now = Date.now()): boolean {
		const lastHeal = this.healedAt.get(key)
		if (lastHeal !== undefined && now - lastHeal < this.cooldownMs) {
			return false
		}

		const recent = (this.failures.get(key) || []).filter(t => now - t < this.windowMs)
		recent.push(now)

		if (recent.length >= this.threshold) {
			this.failures.delete(key)
			this.healedAt.set(key, now)
			this.prune(now)
			return true
		}

		this.failures.set(key, recent)
		this.prune(now)
		return false
	}

	private prune(now: number) {
		if (this.failures.size + this.healedAt.size <= this.maxEntries) {
			return
		}

		for (const [key, times] of this.failures) {
			if (!times.some(t => now - t < this.windowMs)) {
				this.failures.delete(key)
			}
		}

		for (const [key, at] of this.healedAt) {
			if (now - at >= this.cooldownMs) {
				this.healedAt.delete(key)
			}
		}
	}
}

/** Errores de descifrado de grupo que indican sender-key desincronizada. */
export const isSenderKeyDesyncError = (error: unknown): boolean => {
	const message = error instanceof Error ? error.message : String(error ?? '')
	return /bad mac|invalid.*mac|failed to decrypt|no session|missing.*sender|invalid message/i.test(message)
}
