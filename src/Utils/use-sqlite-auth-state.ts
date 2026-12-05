/**
 * src/Utils/use-sqlite-auth-state.ts
 *
 * Port de Elaina (src/Utils/use-sqlite-auth-state.js + .d.ts, MIT).
 * Guarda el estado de autenticación en SQLite con `better-sqlite3`
 * (peer opcional, ver `package.json`): dos tablas, `creds` (una fila) y
 * `signal_keys` (type, id, value), con WAL y transacciones para los
 * writes. Se puede pasar una conexión ya abierta con `opts.database`.
 *
 * Alternativa a `useKeyvAuthState` para quien ya usa SQLite; no es un
 * reemplazo. Sin la dependencia instalada, `loadOptionalModule` falla
 * con un error que dice cómo instalarla.
 */

import { proto } from '../../WAProto/index.js'
import type { AuthenticationState } from '../Types'
import { loadOptionalModule } from './auth-store'
import { initAuthCreds } from './auth-utils'
import { BufferJSON } from './generics'

const CREDS_ROW_KEY = '__creds__'

const CREATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS creds (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signal_keys (
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (type, id)
);
CREATE INDEX IF NOT EXISTS signal_keys_type_idx ON signal_keys(type);
`

export type SqliteAuthStateOptions = {
	/** Path to the SQLite database. Used when `database` is not supplied. */
	dbPath?: string
	/** An existing better-sqlite3 connection. */

	database?: any
}

export async function useSqliteAuthState(opts: SqliteAuthStateOptions): Promise<{
	state: AuthenticationState
	saveCreds: () => Promise<void>
	clearAuth: () => Promise<void>
	close: () => Promise<void>
}> {
	let db: any
	let owned = false
	if (opts.database) {
		db = opts.database
	} else {
		const Database = await loadOptionalModule('better-sqlite3', 'useSqliteAuthState')
		db = new Database(opts.dbPath)
		owned = true
	}

	db.pragma('journal_mode = WAL')
	db.pragma('synchronous = NORMAL')
	db.exec(CREATE_SCHEMA_SQL)

	const stmts = {
		credsSelect: db.prepare('SELECT value FROM creds WHERE key = ?'),
		credsUpsert: db.prepare(
			'INSERT INTO creds (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
		),
		keySelect: db.prepare('SELECT value FROM signal_keys WHERE type = ? AND id = ?'),
		keyUpsert: db.prepare(
			'INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value'
		),
		keyDelete: db.prepare('DELETE FROM signal_keys WHERE type = ? AND id = ?'),
		keyListIds: db.prepare('SELECT id FROM signal_keys WHERE type = ?'),
		keyList: db.prepare('SELECT id, value FROM signal_keys WHERE type = ?'),
		clearKeys: db.prepare('DELETE FROM signal_keys'),
		clearCreds: db.prepare('DELETE FROM creds')
	}

	const loadCreds = () => {
		const row = stmts.credsSelect.get(CREDS_ROW_KEY)
		if (!row) {
			return initAuthCreds()
		}

		return JSON.parse(row.value, BufferJSON.reviver)
	}

	const persistCreds = (creds: AuthenticationState['creds']) => {
		stmts.credsUpsert.run(CREDS_ROW_KEY, JSON.stringify(creds, BufferJSON.replacer))
	}

	const creds = loadCreds()

	return {
		state: {
			creds,
			keys: {
				get: async (type, ids) => {
					const data: { [_: string]: any } = {}
					for (const id of ids) {
						const row = stmts.keySelect.get(type, id)
						if (row) {
							let value = JSON.parse(row.value, BufferJSON.reviver)
							if (type === 'app-state-sync-key' && value) {
								value = proto.Message.AppStateSyncKeyData.fromObject(value)
							}

							data[id] = value
						}
					}

					return data
				},
				set: async data => {
					const writeTx = db.transaction(() => {
						for (const category in data) {
							for (const id in data[category as keyof typeof data]) {
								const value = data[category as keyof typeof data]![id]
								if (value !== null && value !== undefined) {
									const stringified = JSON.stringify(value, BufferJSON.replacer)
									stmts.keyUpsert.run(category, id, stringified)
								} else {
									stmts.keyDelete.run(category, id)
								}
							}
						}
					})
					writeTx()
				}
			}
		},
		saveCreds: async () => {
			persistCreds(creds)
		},
		clearAuth: async () => {
			const wipe = db.transaction(() => {
				stmts.clearKeys.run()
				stmts.clearCreds.run()
			})
			wipe()
		},
		close: async () => {
			if (owned) {
				db.close()
			}
		}
	}
}
