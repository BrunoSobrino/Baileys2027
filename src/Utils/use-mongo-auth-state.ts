/**
 * src/Utils/use-mongo-auth-state.ts
 *
 * Port de Elaina (src/Utils/use-mongo-auth-state.js + .d.ts, MIT).
 * Guarda el estado de autenticación en MongoDB (`mongodb`, peer opcional,
 * ver `package.json`): una colección (por defecto `baileys_auth`) con un
 * documento por (session, type, id), índice único sobre esas tres claves.
 * Se puede pasar una colección o una db ya abiertas, o una uri.
 *
 * Alternativa a `useKeyvAuthState` para quien ya usa MongoDB; no es un
 * reemplazo. El valor real del lote es `useSingleFileAuthState` y
 * `useSqliteAuthState`; estos stores de BD existen para no reescribir el
 * backend cuando el bot ya vive en una base de datos.
 */

import type { AuthenticationState } from '../Types'
import { type AuthStore, loadOptionalModule, makeAuthStateFromStore } from './auth-store'

export interface MongoAuthStateOptions {
	collection?: any

	db?: any
	uri?: string

	clientOptions?: any
	dbName?: string
	collectionName?: string
	session?: string
}

export async function useMongoAuthState(opts: MongoAuthStateOptions = {}): Promise<{
	state: AuthenticationState
	saveCreds: () => Promise<void>
	clearAuth: () => Promise<void>
	close: () => Promise<void>
}> {
	const session = opts.session ?? 'default'
	let collection = opts.collection

	let client: any
	if (!collection) {
		let db = opts.db
		if (!db) {
			if (!opts.uri) {
				throw new Error('useMongoAuthState needs a collection, a db, or a uri')
			}

			const mongodb = await loadOptionalModule('mongodb', 'useMongoAuthState')
			client = new mongodb.MongoClient(opts.uri, opts.clientOptions)
			await client.connect()
			db = client.db(opts.dbName)
		}

		collection = db.collection(opts.collectionName ?? 'baileys_auth')
	}

	await collection.createIndex({ session: 1, type: 1, id: 1 }, { unique: true })

	const store: AuthStore = {
		read: async (type, id) => {
			const doc = await collection.findOne({ session, type, id })
			return doc?.value ?? null
		},
		readMany: async (type, ids) => {
			if (!ids.length) {
				return {}
			}

			const docs = await collection.find({ session, type, id: { $in: ids } }).toArray()
			const rows: Record<string, any> = {}
			for (const doc of docs) {
				rows[doc.id] = doc.value
			}

			return rows
		},
		write: async (type, id, value) => {
			await collection.updateOne({ session, type, id }, { $set: { value } }, { upsert: true })
		},
		apply: async (writes, removals) => {
			const operations: any[] = []
			for (const entry of writes) {
				operations.push({
					updateOne: {
						filter: { session, type: entry.type, id: entry.id },
						update: { $set: { value: entry.value } },
						upsert: true
					}
				})
			}

			for (const entry of removals) {
				operations.push({
					deleteOne: {
						filter: { session, type: entry.type, id: entry.id }
					}
				})
			}

			await collection.bulkWrite(operations, { ordered: false })
		},
		clear: async () => {
			await collection.deleteMany({ session })
		},
		close: async () => {
			await client?.close()
		}
	}

	return makeAuthStateFromStore(store)
}
