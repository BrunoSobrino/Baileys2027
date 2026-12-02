import { proto } from '../../WAProto/index.js'
import type { AuthenticationCreds, AuthenticationState, SignalDataSet, SignalDataTypeMap } from '../Types'
import { initAuthCreds } from './auth-utils'
import { BufferJSON } from './generics'
import logger from './logger'

// ── Default constants ─────────────────────────────────────────────────────────

export const DEFAULT_PREKEY_RETENTION = 100
export const DEFAULT_CLEANUP_THRESHOLD = 50
export const CLEANUP_INTERVAL_MS = 10 * 60 * 1000 // 10 minutes
export const DEFAULT_COLLECTION_NAME = 'baileys_auth'

// Protocol adapters mapping connection string protocols to keyv packages
export const PROTOCOL_ADAPTERS: Record<string, string> = {
	'redis:': '@keyv/redis',
	'rediss:': '@keyv/redis',
	'mongodb:': '@keyv/mongo',
	'mongodb+srv:': '@keyv/mongo',
	'postgresql:': '@keyv/postgres',
	'postgres:': '@keyv/postgres',
	'mysql:': '@keyv/mysql',
	'sqlite:': '@keyv/sqlite',
	'etcd:': '@keyv/etcd',
	'memcache:': '@keyv/memcache',
	'memcached:': '@keyv/memcache'
}

const COLLECTION_KEY: Record<string, string> = {
	'@keyv/mongo': 'collection',
	'@keyv/postgres': 'table',
	'@keyv/mysql': 'table',
	'@keyv/sqlite': 'table'
}

// ── Helper Serialization ──────────────────────────────────────────────────────

export const bootstrapCreds = (raw: any): AuthenticationCreds => raw ?? initAuthCreds()
export const patchAppStateKey = (type: string, v: any) =>
	type === 'app-state-sync-key' && v ? proto.Message.AppStateSyncKeyData.fromObject(v) : v
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const ser = (v: any) =>
	v === null || v === undefined ? null : JSON.parse(JSON.stringify(v, BufferJSON.replacer))
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const deser = (raw: any): any => {
	if (raw === null || raw === undefined) {
		return null
	}

	let p: any =
		typeof raw === 'string'
			? (() => {
					try {
						return JSON.parse(raw)
					} catch {
						return raw
					}
				})()
			: raw
	let depth = 0
	while (
		depth++ < 3 &&
		p &&
		typeof p === 'object' &&
		!Array.isArray(p) &&
		Object.keys(p).length === 1 &&
		'value' in p
	) {
		p = p.value
	}

	if (p === null || p === undefined) {
		return null
	}

	if (typeof p === 'object' && '__checksum' in p && 'data' in p) {
		p = p.data
	}

	return JSON.parse(JSON.stringify(p), BufferJSON.reviver)
}

// ── Adapter resolution ────────────────────────────────────────────────────────

const _adapterCache = new Map<string, any>()
export const clearAdapterCache = () => _adapterCache.clear()

const resolveAdapter = async (conn: string, col?: string, namespace?: string): Promise<any> => {
	const ck = `${conn}::${col ?? ''}::${namespace ?? ''}`
	if (_adapterCache.has(ck)) {
		return _adapterCache.get(ck)
	}

	let protocol: string
	try {
		protocol = new URL(conn).protocol
	} catch {
		throw new Error(`[Auth] Invalid connection string: "${conn}"`)
	}

	const pkg = PROTOCOL_ADAPTERS[protocol]
	if (!pkg) {
		throw new Error(
			`[Auth] Unsupported protocol "${protocol}" — supported: ${Object.keys(PROTOCOL_ADAPTERS)
				.map(p => p.replace(':', ''))
				.join(', ')}`
		)
	}

	let mod: any
	try {
		mod = await import(pkg)
	} catch (e: any) {
		if (e.code === 'ERR_MODULE_NOT_FOUND') {
			throw new Error(`[Auth] "${pkg}" adapter is required — please run: npm i ${pkg}`)
		}

		throw e
	}

	const Adapter = mod.default ?? mod[Object.keys(mod)[0]!]
	const optKey = COLLECTION_KEY[pkg]
	const adapter = col && optKey ? new Adapter({ url: conn, uri: conn, [optKey]: col }) : new Adapter(conn)
	adapter.setMaxListeners?.(0)
	if (namespace) {
		adapter.namespace = namespace
	}

	_adapterCache.set(ck, adapter)
	return adapter
}

const resolveStore = async (backend: any, col?: string, namespace?: string): Promise<any> => {
	if (backend === null || backend === undefined) {
		return null
	}

	if (typeof backend === 'string') {
		return resolveAdapter(backend, col, namespace)
	}

	let KeyvClass: any
	try {
		const keyvMod: any = await import('keyv')
		KeyvClass = keyvMod.Keyv || keyvMod.default
	} catch {
		// Keyv not imported yet
	}

	if (KeyvClass && backend instanceof KeyvClass) {
		return backend.opts?.store ?? backend.store ?? null
	}

	// Scoped prototype namespace so we don't mutate the original store instance
	const scoped = Object.create(backend)
	if (namespace) {
		scoped.namespace = namespace
	}

	return scoped
}

const makeKeyv = async (store: any, namespace?: string): Promise<any> => {
	let KeyvClass: any
	try {
		const keyvMod: any = await import('keyv')
		KeyvClass = keyvMod.Keyv || keyvMod.default
	} catch {
		throw new Error('[Auth] The "keyv" package is required to use useKeyvAuthState — please run: npm i keyv')
	}

	const keyv = store ? new KeyvClass({ store, namespace }) : new KeyvClass({ namespace })
	keyv.setMaxListeners?.(0)
	return keyv
}

// ── Keyv instance cache ───────────────────────────────────────────────────────

const _keyvCache = new WeakMap<object, Map<string, any>>()

const getKeyv = async (store: any, namespace?: string): Promise<any> => {
	const bind = (k: any) => (
		k.on?.('error', (err: any) => logger.warn({ err: err?.message, namespace }, '[Auth] store error')),
		k
	)
	if (!store) {
		return bind(await makeKeyv(null, namespace))
	}

	if (!_keyvCache.has(store)) {
		_keyvCache.set(store, new Map())
	}

	const nsMap = _keyvCache.get(store)!
	const key = namespace ?? ''
	if (nsMap.has(key)) {
		return nsMap.get(key)
	}

	const keyv = bind(await makeKeyv(store, namespace))
	nsMap.set(key, keyv)
	return keyv
}

// ── Multi-backend support (Per-Type Routing) ──────────────────────────────────

type BackendMap = {
	get: (type: string) => any
	all: any[]
	stores: any[]
}

const isMultiBackend = (backend: any): boolean =>
	backend !== null && typeof backend === 'object' && !Array.isArray(backend) && typeof backend.get !== 'function'

const resolveBackendMap = async (backend: any, sessionId: string, collectionName: string): Promise<BackendMap> => {
	if (!isMultiBackend(backend)) {
		const store = await resolveStore(backend, collectionName, sessionId)
		const keyv = await getKeyv(store, sessionId)
		return { get: () => keyv, all: [keyv], stores: [store] }
	}

	const entries = Object.entries(backend)
	if (!entries.length) {
		throw new Error('[Auth] backend map must have at least one entry')
	}

	const resolved = new Map<any, { store: any; keyv: any }>()
	for (const [, b] of entries) {
		if (!resolved.has(b)) {
			const store = await resolveStore(b, collectionName, sessionId)
			resolved.set(b, { store, keyv: await getKeyv(store, sessionId) })
		}
	}

	const typeMap = Object.fromEntries(entries.map(([type, b]) => [type, resolved.get(b)!.keyv]))
	const defaultKeyv = resolved.get(entries[0]![1])!.keyv
	return {
		get: (type: string) => typeMap[type] ?? defaultKeyv,
		all: [...new Set([...resolved.values()].map(r => r.keyv))],
		stores: [...new Set([...resolved.values()].map(r => r.store))]
	}
}

export type KeyvAuthStateOptions = {
	/** cuántas prekeys viejas conservar (def. 100) */
	preKeyRetention?: number
	/** cada cuántas prekeys nuevas se limpia (def. 50) */
	cleanupThreshold?: number
	/** nombre de la colección/tabla (def. 'baileys_auth') */
	collectionName?: string
}

// ── Keyv-backed auth state ────────────────────────────────────────────────────

/**
 * useKeyvAuthState:
 * Guarda la sesión en un backend Keyv (Redis, Mongo, Postgres, MySQL, SQLite,
 * etc.) en vez de archivos, con limpieza automática de prekeys viejas.
 * Acepta un solo backend (connection string, instancia Keyv o store) o un
 * mapa por tipo para repartir cada tipo de dato en un backend distinto.
 *
 * Ejemplo por tipo:
 * ```ts
 * const { state, saveCreds, clearSession } = await useKeyvAuthState('bot1', {
 *   'creds':                  'postgresql://user:pass@localhost/db',
 *   'pre-key':                'redis://localhost:6379',
 *   'session':                'redis://localhost:6379',
 *   'app-state-sync-key':     'mongodb://localhost/baileys',
 *   'app-state-sync-version': 'mongodb://localhost/baileys',
 *   'sender-key':             'redis://localhost:6379',
 *   'sender-key-memory':      'redis://localhost:6379',
 * })
 * ```
 * Requiere el paquete `keyv` (y el adaptador del backend que se use).
 */
export const useKeyvAuthState = async (
	sessionId: string,
	backend: any,
	opts: KeyvAuthStateOptions = {}
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void>; clearSession: () => Promise<void> }> => {
	const {
		preKeyRetention = DEFAULT_PREKEY_RETENTION,
		cleanupThreshold = DEFAULT_CLEANUP_THRESHOLD,
		collectionName = DEFAULT_COLLECTION_NAME
	} = opts
	const bmap = await resolveBackendMap(backend, sessionId, collectionName)
	const credsKeyv = bmap.get('creds')

	const kn = (type: string, id: string) => `${type}-${id}`
	const credsKey = 'creds'
	const creds = bootstrapCreds(deser(await credsKeyv.get(credsKey)))
	let cleanupRunning = false,
		lastCleanupAt = 0,
		lastCleanedId = creds.nextPreKeyId

	const cleanOldPreKeys = async () => {
		if (cleanupRunning || Date.now() - lastCleanupAt < CLEANUP_INTERVAL_MS) {
			return
		}

		cleanupRunning = true
		try {
			const minId = creds.nextPreKeyId - preKeyRetention
			if (minId <= 0) {
				return
			}

			const ids: string[] = []
			for (let id = Math.max(0, lastCleanedId - preKeyRetention); id < minId; id++) {
				ids.push(kn('pre-key', String(id)))
			}

			if (ids.length) {
				const preKeyBackend = bmap.get('pre-key')
				if (typeof preKeyBackend.deleteMany === 'function') {
					await preKeyBackend.deleteMany(ids)
				} else {
					await Promise.all(ids.map(id => preKeyBackend.delete(id)))
				}
			}

			lastCleanupAt = Date.now()
			lastCleanedId = creds.nextPreKeyId
		} catch (e: any) {
			logger.warn({ err: e.message, sessionId }, '[Auth] prekey cleanup failed')
		} finally {
			cleanupRunning = false
		}
	}

	cleanOldPreKeys().catch(() => {})

	const keys = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			if (!ids.length) {
				return {}
			}

			const keyv = bmap.get(type)
			let raws: any[]
			if (typeof keyv.getMany === 'function') {
				raws = await keyv.getMany(ids.map(id => kn(type, id)))
			} else {
				raws = await Promise.all(ids.map(id => keyv.get(kn(type, id))))
			}

			return Object.fromEntries(ids.map((id, i) => [id, patchAppStateKey(type as string, deser(raws[i]))]))
		},
		set: async (data: SignalDataSet) => {
			const byKeyv = new Map<any, { sets: { key: string; value: any }[]; dels: string[] }>()
			for (const type in data) {
				const keyv = bmap.get(type)
				if (!byKeyv.has(keyv)) {
					byKeyv.set(keyv, { sets: [], dels: [] })
				}

				const bucket = byKeyv.get(keyv)!
				for (const id in (data as any)[type]) {
					const v = (data as any)[type][id],
						k = kn(type, id)
					if (v !== null && v !== undefined) {
						bucket.sets.push({ key: k, value: ser(v) })
					} else {
						bucket.dels.push(k)
					}
				}
			}

			await Promise.all(
				[...byKeyv.entries()].map(([keyv, { sets, dels }]) =>
					Promise.all([
						sets.length
							? typeof keyv.setMany === 'function'
								? keyv.setMany(sets)
								: Promise.all(sets.map(s => keyv.set(s.key, s.value)))
							: null,
						dels.length
							? typeof keyv.deleteMany === 'function'
								? keyv.deleteMany(dels)
								: Promise.all(dels.map(k => keyv.delete(k)))
							: null
					])
				)
			)
		}
	}

	const saveCreds = async () => {
		if (creds.nextPreKeyId - lastCleanedId >= cleanupThreshold) {
			cleanOldPreKeys().catch(() => {})
		}

		await credsKeyv.set(credsKey, ser(creds))
	}

	const clearSession = async () => {
		try {
			await Promise.all(bmap.all.map((keyv: any) => keyv.clear?.()))
		} catch (e: any) {
			logger.warn({ err: e.message, sessionId }, '[Auth] clearSession failed')
		}

		bmap.stores?.forEach(store => {
			const nsMap = _keyvCache.get(store)
			if (nsMap) {
				nsMap.delete(sessionId)
			}
		})
	}

	return { state: { creds, keys }, saveCreds, clearSession }
}

export const hasKeyvAuth = async (
	sessionId: string,
	backend: any,
	opts: KeyvAuthStateOptions = {}
): Promise<boolean> => {
	try {
		const b = isMultiBackend(backend) ? Object.values(backend)[0] : backend
		const bmap = await resolveBackendMap(b, sessionId, opts.collectionName ?? DEFAULT_COLLECTION_NAME)
		const parsed = deser(await bmap.get('creds').get('creds'))
		return !!(parsed?.noiseKey && parsed?.signedIdentityKey)
	} catch {
		return false
	}
}
