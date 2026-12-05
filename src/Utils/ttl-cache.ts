/**
 * src/Utils/ttl-cache.ts
 *
 * Port de Elaina (src/Utils/ttl-cache.js, MIT).
 * `TTLCache`: caché en memoria con TTL basada en `lru-cache` (ya dependencia
 * de Baileys2027, ^11.1.0), con API estilo node-cache
 * (get/set/mget/mset/del/take/keys/flushAll/getStats).
 * Solo memoria, sin I/O.
 *
 * Nota de integración: Elaina importaba `DEFAULT_CACHE_MAX_KEYS` (20000) de
 * su `src/Defaults/index.js`; Baileys2027 no define esa constante, así que el
 * mismo valor vive aquí como `DEFAULT_TTL_CACHE_MAX_KEYS`.
 */

import { LRUCache } from 'lru-cache'

/** Mismo valor que `DEFAULT_CACHE_MAX_KEYS` en Elaina (su Defaults no existe aquí). */
export const DEFAULT_TTL_CACHE_MAX_KEYS = 20000

const asKey = (key: unknown): string => (typeof key === 'string' ? key : String(key))

const toMilliseconds = (seconds: unknown): number => {
	const value = Number(seconds)
	return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) : 0
}

export type TTLCacheOptions = {
	/** TTL por defecto en segundos (0 = sin expiración). */
	stdTTL?: number
	maxKeys?: number
	max?: number
	/** TTL por defecto en milisegundos; tiene prioridad sobre `stdTTL`. */
	ttl?: number
}

export class TTLCache {
	#store: LRUCache<string, any, unknown>

	#ttl: number

	#hits = 0

	#misses = 0

	constructor({ stdTTL = 0, maxKeys, max, ttl }: TTLCacheOptions = {}) {
		this.#ttl = ttl !== undefined ? Number(ttl) || 0 : toMilliseconds(stdTTL)
		const limit = Number(max ?? maxKeys)
		this.#store = new LRUCache({
			max: Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_TTL_CACHE_MAX_KEYS,
			...(this.#ttl ? { ttl: this.#ttl } : {})
		})
	}

	get(key: unknown): unknown {
		const value = this.#store.get(asKey(key))
		if (value === undefined) {
			this.#misses += 1
		} else {
			this.#hits += 1
		}

		return value
	}

	set(key: unknown, value: unknown, ttl?: unknown): boolean {
		const override = toMilliseconds(ttl)
		this.#store.set(asKey(key), value, override ? { ttl: override } : undefined)
		return true
	}

	has(key: unknown): boolean {
		return this.#store.has(asKey(key))
	}

	del(keys: unknown | unknown[]): number {
		const list = Array.isArray(keys) ? keys : [keys]
		let removed = 0
		for (const key of list) {
			if (this.#store.delete(asKey(key))) {
				removed += 1
			}
		}

		return removed
	}

	take(key: unknown): unknown {
		const value = this.get(key)
		this.del(key)
		return value
	}

	mget(keys: unknown | unknown[]): Record<string, unknown> {
		const found: Record<string, unknown> = {}
		for (const key of Array.isArray(keys) ? keys : [keys]) {
			const value = this.get(key)
			if (value !== undefined) {
				found[key as string] = value
			}
		}

		return found
	}

	mset(list: Array<{ key: unknown; value?: unknown; val?: unknown; ttl?: unknown }> | undefined | null): boolean {
		for (const item of list ?? []) {
			this.set(item.key, item.value ?? item.val, item.ttl)
		}

		return true
	}

	keys(): string[] {
		return [...this.#store.keys()]
	}

	flushAll(): void {
		this.#store.clear()
		this.#hits = 0
		this.#misses = 0
	}

	getStats(): { hits: number; misses: number; keys: number; ksize: number; vsize: number } {
		return { hits: this.#hits, misses: this.#misses, keys: this.#store.size, ksize: 0, vsize: 0 }
	}

	close(): void {
		this.#store.clear()
	}

	on(): this {
		return this
	}

	off(): this {
		return this
	}

	removeAllListeners(): this {
		return this
	}

	get size(): number {
		return this.#store.size
	}
}

export default TTLCache
