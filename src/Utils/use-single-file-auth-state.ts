/**
 * src/Utils/use-single-file-auth-state.ts
 *
 * Port de Elaina (src/Utils/use-single-file-auth-state.js + .d.ts, MIT).
 * Guarda todo el estado de autenticación (creds + claves de señal) en un
 * solo archivo JSON, con caché LRU en memoria, mutex para lecturas/
 * escrituras y flush diferido (3 s) con escritura atómica (temporal +
 * rename). El archivo se crea con modo 0600.
 *
 * Es la alternativa de un solo archivo a `useMultiFileAuthState` (un
 * archivo por clave) y a `useKeyvAuthState`; útil cuando se prefiere un
 * único fichero portable. No es un reemplazo: cada backend tiene su caso.
 */

import { Mutex } from 'async-mutex'
import { randomBytes } from 'crypto'
import { chmod, readFile, rename, stat, unlink, writeFile } from 'fs/promises'
import { LRUCache } from 'lru-cache'
import { proto } from '../../WAProto/index.js'
import { DEFAULT_CACHE_TTLS } from '../Defaults'
import type { AuthenticationState } from '../Types'
import { initAuthCreds } from './auth-utils'
import { BufferJSON } from './generics'

const FLUSH_TIMEOUT_MS = 3000

export const useSingleFileAuthState = async (
	fileName: string
): Promise<{
	state: AuthenticationState
	saveCreds: () => Promise<void>
	flush: () => Promise<void>
	close: () => Promise<void>
}> => {
	const cache = new LRUCache<string, any>({
		max: 20000,
		ttl: 1000 * DEFAULT_CACHE_TTLS.SIGNAL_STORE,
		updateAgeOnGet: false,
		updateAgeOnHas: false,
		ttlAutopurge: true
	})

	const mutex = new Mutex()
	let fileData: Record<string, any> = {}
	let isLoaded = false
	let flushTimeout: NodeJS.Timeout | null = null
	let flushPromise: Promise<void> | null = null
	let flushError: unknown = null
	let dirty = false

	const loadKey = async () => {
		return await mutex.runExclusive(async () => {
			if (isLoaded) {
				return
			}

			try {
				const data = JSON.parse(await readFile(fileName, 'utf-8'), BufferJSON.reviver)
				fileData = data || {}
				for (const [keyName, value] of Object.entries(fileData)) {
					cache.set(keyName, value)
				}
			} catch (error: any) {
				if (error?.code !== 'ENOENT') {
					// `cause` es ES2022 y el lib del repo es ES2020: se asigna por cast.
					const wrapped = new Error(`failed to read auth file ${fileName}: ${error.message}`) as Error & {
						cause: unknown
					}
					wrapped.cause = error
					throw wrapped
				}

				fileData = {}
			}

			isLoaded = true
		})
	}

	const persist = async () => {
		await mutex.runExclusive(async () => {
			if (!dirty) {
				return
			}

			const tempFile = `${fileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
			const serialized = JSON.stringify(fileData, BufferJSON.replacer)
			dirty = false
			try {
				await writeFile(tempFile, serialized, { mode: 0o600 })
				await rename(tempFile, fileName)
			} catch (error) {
				dirty = true
				await unlink(tempFile).catch(() => {})
				throw error
			}
		})
	}

	const runScheduledFlush = async () => {
		try {
			await persist()
			flushError = null
		} catch (error) {
			flushError = error
		}
	}

	const scheduleFlush = () => {
		if (flushTimeout) {
			return
		}

		flushTimeout = setTimeout(() => {
			flushTimeout = null
			const current = runScheduledFlush()
			flushPromise = current
			void current.finally(() => {
				if (flushPromise === current) {
					flushPromise = null
				}
			})
		}, FLUSH_TIMEOUT_MS)
	}

	const flush = async () => {
		if (flushTimeout) {
			clearTimeout(flushTimeout)
			flushTimeout = null
		}

		if (flushPromise) {
			await flushPromise
		}

		if (flushError) {
			const error = flushError
			flushError = null
			throw error
		}

		await persist()
	}

	const writeKey = (keyName: string, value: unknown) => {
		cache.set(keyName, value)
		fileData[keyName] = value
		dirty = true
		scheduleFlush()
	}

	const removeKey = (keyName: string) => {
		cache.delete(keyName)
		delete fileData[keyName]
		dirty = true
		scheduleFlush()
	}

	const fileInfo = await stat(fileName).catch(error => {
		if (error?.code === 'ENOENT') {
			return null
		}

		throw error
	})

	if (!fileInfo) {
		await writeFile(fileName, '{}', { mode: 0o600 })
	} else if (!fileInfo.isFile()) {
		throw new Error(
			`found something that is not a file at ${fileName}, either delete it or specify a different location`
		)
	}

	await chmod(fileName, 0o600)
	await loadKey()

	const creds = fileData['creds'] || initAuthCreds()

	return {
		state: {
			creds,
			keys: {
				get: (type, ids) => {
					const data: { [_: string]: any } = {}
					for (const id of ids) {
						const keyName = type + id
						let value = cache.get(keyName)
						if (value === undefined && fileData[keyName] !== undefined) {
							value = fileData[keyName]
							cache.set(keyName, value)
						}

						if (type === 'app-state-sync-key' && value) {
							value = proto.Message.AppStateSyncKeyData.fromObject(value)
						}

						data[id] = value
					}

					return data
				},
				set: data => {
					for (const category in data) {
						for (const id in data[category as keyof typeof data]) {
							const keyName = category + id
							const value = data[category as keyof typeof data]![id]
							value !== null && value !== undefined ? writeKey(keyName, value) : removeKey(keyName)
						}
					}
				}
			}
		},
		saveCreds: async () => {
			writeKey('creds', creds)
			await flush()
		},
		flush,
		close: async () => {
			await flush()
			cache.clear()
		}
	}
}
