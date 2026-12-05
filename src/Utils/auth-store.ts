/**
 * src/Utils/auth-store.ts
 *
 * Port de Elaina (src/Utils/auth-store.js + auth-store.d.ts, MIT).
 * Adaptador genérico entre un almacén de claves/valor y el
 * `AuthenticationState` de Baileys: los stores de BD (Mongo, MySQL,
 * Postgres, Redis) se construyen encima de él con `makeAuthStateFromStore`.
 * No es un reemplazo de `useKeyvAuthState`: es una alternativa para quien
 * ya guarda el estado en su propia base de datos.
 *
 * `loadOptionalModule` carga en runtime los drivers de BD, que son peers
 * opcionales (ver `package.json`): si el peer no está instalado, el error
 * dice qué instalar en vez de fallar con un `Cannot find module` críptico.
 */

import { proto } from '../../WAProto/index.js'
import type { AuthenticationState } from '../Types'
import { initAuthCreds } from './auth-utils'
import { BufferJSON } from './generics'

export const CREDS_KEY = 'creds'

export const encodeAuthValue = (value: unknown): string => JSON.stringify(value, BufferJSON.replacer)

export const decodeAuthValue = (type: string, raw: unknown): unknown => {
	if (raw === null || raw === undefined) {
		return null
	}

	const value = typeof raw === 'string' ? JSON.parse(raw, BufferJSON.reviver) : raw
	if (type === 'app-state-sync-key' && value) {
		return proto.Message.AppStateSyncKeyData.fromObject(value)
	}

	return value
}

/** Carga un módulo opcional por nombre; si falta, el error dice cómo instalarlo. */
export const loadOptionalModule = async (name: string, usedBy: string): Promise<any> => {
	try {
		const mod = await import(name)
		return mod.default ?? mod
	} catch (err) {
		const helpful = new Error(
			`\`${name}\` is required for \`${usedBy}\`. Install it as a peer dependency: \`npm install ${name}\`.`
		) as Error & { cause: unknown }
		helpful.cause = err
		throw helpful
	}
}

export interface AuthStoreEntry {
	type: string
	id: string
	value: string
}

export interface AuthStore {
	read: (type: string, id: string) => Promise<any>
	readMany: (type: string, ids: string[]) => Promise<Record<string, any>>
	write: (type: string, id: string, value: string) => Promise<void>
	apply: (writes: AuthStoreEntry[], removals: Omit<AuthStoreEntry, 'value'>[]) => Promise<void>
	clear: () => Promise<void>
	close?: () => Promise<void>
}

export const makeAuthStateFromStore = async (
	store: AuthStore
): Promise<{
	state: AuthenticationState
	saveCreds: () => Promise<void>
	clearAuth: () => Promise<void>
	close: () => Promise<void>
}> => {
	const stored = await store.read(CREDS_KEY, CREDS_KEY)
	const creds = (decodeAuthValue(CREDS_KEY, stored) as AuthenticationState['creds']) ?? initAuthCreds()

	const state: AuthenticationState = {
		creds,
		keys: {
			get: async (type, ids) => {
				const data: { [id: string]: any } = {}
				const rows = await store.readMany(type, ids)
				for (const id of ids) {
					const value = decodeAuthValue(type, rows[id])
					if (value !== null && value !== undefined) {
						data[id] = value
					}
				}

				return data
			},
			set: async data => {
				const writes: AuthStoreEntry[] = []
				const removals: Omit<AuthStoreEntry, 'value'>[] = []
				for (const type in data) {
					for (const id in data[type as keyof typeof data]) {
						const value = data[type as keyof typeof data]![id]
						if (value !== null && value !== undefined) {
							writes.push({ type, id, value: encodeAuthValue(value) })
						} else {
							removals.push({ type, id })
						}
					}
				}

				if (writes.length || removals.length) {
					await store.apply(writes, removals)
				}
			}
		}
	}

	return {
		state,
		saveCreds: async () => {
			await store.write(CREDS_KEY, CREDS_KEY, encodeAuthValue(creds))
		},
		clearAuth: async () => {
			await store.clear()
		},
		close: async () => {
			await store.close?.()
		}
	}
}
