/**
 * src/Utils/use-mysql-auth-state.ts
 *
 * Port de Elaina (src/Utils/use-mysql-auth-state.js + .d.ts, MIT).
 * Guarda el estado de autenticación en MySQL/MariaDB (`mysql2/promise`,
 * peer opcional, ver `package.json`): una tabla (por defecto
 * `baileys_auth`) con clave primaria (session, type, id). Los writes van
 * en transacción. Se puede pasar un pool ya abierto, una uri o un config.
 * El nombre de la tabla se valida como identificador simple antes de
 * interpolarlo (los valores siempre van por parámetros).
 *
 * Alternativa a `useKeyvAuthState` para quien ya usa MySQL; no es un
 * reemplazo.
 */

import type { AuthenticationState } from '../Types'
import { type AuthStore, loadOptionalModule, makeAuthStateFromStore } from './auth-store'

const quoteIdentifier = (name: string) => {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
		throw new Error(`table name must be a plain identifier, got ${JSON.stringify(name)}`)
	}

	return `\`${name}\``
}

export interface MySQLAuthStateOptions {
	pool?: any
	uri?: string

	config?: any
	table?: string
	session?: string
}

export async function useMySQLAuthState(opts: MySQLAuthStateOptions = {}): Promise<{
	state: AuthenticationState
	saveCreds: () => Promise<void>
	clearAuth: () => Promise<void>
	close: () => Promise<void>
}> {
	const table = quoteIdentifier(opts.table ?? 'baileys_auth')
	const session = opts.session ?? 'default'
	let pool = opts.pool
	let owned = false
	if (!pool) {
		if (!opts.uri && !opts.config) {
			throw new Error('useMySQLAuthState needs a pool, a uri, or a config')
		}

		const mysql = await loadOptionalModule('mysql2/promise', 'useMySQLAuthState')
		pool = mysql.createPool(opts.config ?? opts.uri)
		owned = true
	}

	await pool.query(`CREATE TABLE IF NOT EXISTS ${table} (
        session VARCHAR(128) NOT NULL,
        type VARCHAR(128) NOT NULL,
        id VARCHAR(255) NOT NULL,
        value LONGTEXT NOT NULL,
        PRIMARY KEY (session, type, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`)

	const store: AuthStore = {
		read: async (type, id) => {
			const [rows] = await pool.query(`SELECT value FROM ${table} WHERE session = ? AND type = ? AND id = ?`, [
				session,
				type,
				id
			])
			return rows[0]?.value ?? null
		},
		readMany: async (type, ids) => {
			if (!ids.length) {
				return {}
			}

			const [rows] = await pool.query(`SELECT id, value FROM ${table} WHERE session = ? AND type = ? AND id IN (?)`, [
				session,
				type,
				ids
			])
			const found: Record<string, any> = {}
			for (const row of rows) {
				found[row.id] = row.value
			}

			return found
		},
		write: async (type, id, value) => {
			await pool.query(
				`INSERT INTO ${table} (session, type, id, value) VALUES (?, ?, ?, ?)
                ON DUPLICATE KEY UPDATE value = VALUES(value)`,
				[session, type, id, value]
			)
		},
		apply: async (writes, removals) => {
			const connection = await pool.getConnection()
			try {
				await connection.beginTransaction()
				for (const entry of writes) {
					await connection.query(
						`INSERT INTO ${table} (session, type, id, value) VALUES (?, ?, ?, ?)
                        ON DUPLICATE KEY UPDATE value = VALUES(value)`,
						[session, entry.type, entry.id, entry.value]
					)
				}

				for (const entry of removals) {
					await connection.query(`DELETE FROM ${table} WHERE session = ? AND type = ? AND id = ?`, [
						session,
						entry.type,
						entry.id
					])
				}

				await connection.commit()
			} catch (err) {
				await connection.rollback()
				throw err
			} finally {
				connection.release()
			}
		},
		clear: async () => {
			await pool.query(`DELETE FROM ${table} WHERE session = ?`, [session])
		},
		close: async () => {
			if (owned) {
				await pool.end()
			}
		}
	}

	return makeAuthStateFromStore(store)
}
