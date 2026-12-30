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
import { chmod, copyFile, open, readFile, rename, stat, unlink, writeFile } from 'fs/promises'
import { LRUCache } from 'lru-cache'
import { proto } from '../../WAProto/index.js'
import { DEFAULT_CACHE_TTLS } from '../Defaults'
import type { AuthenticationState } from '../Types'
import { initAuthCreds } from './auth-utils'
import { BufferJSON } from './generics'
import { isCredsRegistered, isCredsUsable, type SessionGuardOptions, validateAuthData } from './session-guard'

const FLUSH_TIMEOUT_MS = 3000
// El respaldo .bak se rota como mucho una vez por minuto en persistencias
// normales (el flush ya va diferido 3 s y el archivo puede pesar MBs);
// al cargar siempre se deja un .bak del estado bueno de arranque.
const BACKUP_MIN_INTERVAL_MS = 60 * 1000

export const useSingleFileAuthState = async (
	fileName: string,
	options: SessionGuardOptions = {}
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
	// SessionGuard: si en disco hay una sesión registrada, jamás se
	// sobrescribe con creds ausentes/inutilizables/sin registrar.
	let registeredOnDisk = false
	let lastBackupAt = 0
	const backupFile = `${fileName}.bak`
	const emit = (event: Parameters<NonNullable<SessionGuardOptions['onEvent']>>[0]) => {
		try {
			options.onEvent?.(event)
		} catch {}
	}

	const readAuthFile = async (path: string) => {
		const parsed = JSON.parse(await readFile(path, 'utf-8'), BufferJSON.reviver)
		return validateAuthData(parsed)
	}

	const quarantineFile = async (path: string) => {
		const target = `${path}.corrupt-${Date.now()}`
		await rename(path, target).catch(() => {})
		await chmod(target, 0o600).catch(() => {})
		emit({ type: 'quarantined-corrupt-file' })
	}

	const loadKey = async () => {
		return await mutex.runExclusive(async () => {
			if (isLoaded) {
				return
			}

			let loaded: ReturnType<typeof validateAuthData> | null = null
			try {
				loaded = await readAuthFile(fileName)
			} catch (error: any) {
				if (error?.code !== 'ENOENT') {
					// Archivo principal corrupto: cuarentena y recuperación
					// desde el respaldo .bak si existe y es válido. Sin
					// respaldo utilizable se arranca vacío (pedirá QR) en
					// vez de entrar en bucle de crash con un archivo ilegible.
					await quarantineFile(fileName)
					loaded = await readAuthFile(backupFile).catch(() => null)
					if (loaded && isCredsUsable(loaded.data['creds'])) {
						emit({ type: 'recovered-from-backup' })
						dirty = true
					} else {
						loaded = null
					}
				}
			}

			if (loaded) {
				fileData = loaded.data
				if (loaded.quarantined.length) {
					emit({ type: 'quarantined-entries', count: loaded.quarantined.length })
					dirty = true
				}

				// Creds corruptas pero resto válido: rescatar solo las creds
				// del respaldo, sin perder las claves Signal actuales.
				if (loaded.credsQuarantined) {
					const backup = await readAuthFile(backupFile).catch(() => null)
					if (backup && isCredsUsable(backup.data['creds'])) {
						fileData['creds'] = backup.data['creds']
						emit({ type: 'creds-recovered-from-backup' })
					}
				}
			} else {
				fileData = {}
			}

			for (const [keyName, value] of Object.entries(fileData)) {
				cache.set(keyName, value)
			}

			registeredOnDisk = isCredsRegistered(fileData['creds'])
			isLoaded = true

			// Respaldo de arranque: .bak con el estado bueno que acabamos
			// de validar, antes de que cualquier escritura lo toque.
			if (options.backup !== false && registeredOnDisk) {
				await copyFile(fileName, backupFile)
					.then(() => chmod(backupFile, 0o600))
					.catch(() => {})
				lastBackupAt = Date.now()
			}
		})
	}

	const persist = async () => {
		await mutex.runExclusive(async () => {
			if (!dirty) {
				return
			}

			// Anti-clobber: una sesión registrada en disco no se
			// sobrescribe con creds ausentes, corruptas o sin registrar
			// (p. ej. un initAuthCreds accidental). Para re-vincular hay
			// que borrar el archivo, como siempre.
			if (registeredOnDisk && !isCredsRegistered(fileData['creds'])) {
				emit({ type: 'persist-refused-clobber' })
				throw new Error(
					`refusing to overwrite registered session in ${fileName} with unregistered credentials; delete the file to re-pair`
				)
			}

			const serialized = JSON.stringify(fileData, BufferJSON.replacer)
			// Validación previa: lo que se va a escribir debe poder
			// releerse y conservar unas creds utilizables si las había.
			const reparsed = validateAuthData(JSON.parse(serialized, BufferJSON.reviver))
			if (fileData['creds'] && !isCredsUsable(reparsed.data['creds'])) {
				throw new Error(`refusing to persist auth file ${fileName}: credentials failed validation`)
			}

			const tempFile = `${fileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
			dirty = false
			try {
				const handle = await open(tempFile, 'w', 0o600)
				try {
					await handle.writeFile(serialized)
					await handle.sync()
				} finally {
					await handle.close()
				}

				// Rotación del respaldo con la versión buena anterior,
				// como mucho una vez por minuto.
				if (options.backup !== false && registeredOnDisk && Date.now() - lastBackupAt >= BACKUP_MIN_INTERVAL_MS) {
					await copyFile(fileName, backupFile)
						.then(() => chmod(backupFile, 0o600))
						.catch(() => {})
					lastBackupAt = Date.now()
				}

				await rename(tempFile, fileName)
				registeredOnDisk = isCredsRegistered(fileData['creds'])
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
