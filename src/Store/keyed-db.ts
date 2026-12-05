/**
 * src/Store/keyed-db.ts
 *
 * Minimal ordered, id-indexed collection used by the in-memory store.
 *
 * Internal replacement for `@adiwajshing/keyed-db` (the dependency the
 * Baileys 6 store used): it covers exactly the surface the store needs —
 * sorted insertion by key, lookup by id, insert-if-absent, upsert, update,
 * delete, filter and JSON serialisation — so the Store adds no new
 * dependency to the package. If the real dependency is ever preferred,
 * only the import in ./make-in-memory-store.ts needs to change.
 *
 * Items are kept sorted by the `key` of the given `Comparable` (binary
 * search on insert); the `compare` function decides the order, e.g. the
 * chat key sorts pinned / newest chats first.
 */

export type Comparable<T, K> = {
	/** computes the sort key of an item */
	key: (item: T) => K
	/** orders two keys: negative if k1 < k2, 0 if equal, positive if k1 > k2 */
	compare: (k1: K, k2: K) => number
}

export class KeyedDB<T, K> {
	private readonly comparable: Comparable<T, K>

	private readonly idGetter: (item: T) => string

	private readonly dict: { [id: string]: T } = {}

	private readonly array: T[] = []

	constructor(comparable: Comparable<T, K>, idGetter: (item: T) => string) {
		this.comparable = comparable
		this.idGetter = idGetter
	}

	/** index of the first item whose key sorts after `key` (binary search) */
	private findInsertIndex(key: K): number {
		let low = 0
		let high = this.array.length

		while (low < high) {
			const mid = (low + high) >> 1
			const midKey = this.comparable.key(this.array[mid]!)

			if (this.comparable.compare(midKey, key) <= 0) {
				low = mid + 1
			} else {
				high = mid
			}
		}

		return low
	}

	private insertSorted(item: T): void {
		const id = this.idGetter(item)

		this.dict[id] = item
		this.array.splice(this.findInsertIndex(this.comparable.key(item)), 0, item)
	}

	private removeFromArray(id: string): void {
		const idx = this.array.findIndex(item => this.idGetter(item) === id)

		if (idx >= 0) {
			this.array.splice(idx, 1)
		}
	}

	/** inserts the items that are not already present; returns the inserted ones */
	insertIfAbsent(...items: T[]): T[] {
		const inserted: T[] = []

		for (const item of items) {
			const id = this.idGetter(item)

			if (!this.dict[id]) {
				this.insertSorted(item)
				inserted.push(item)
			}
		}

		return inserted
	}

	/** inserts the items, replacing any item with the same id */
	upsert(...items: T[]): void {
		for (const item of items) {
			const id = this.idGetter(item)

			if (this.dict[id]) {
				this.removeFromArray(id)
			}

			this.insertSorted(item)
		}
	}

	/** applies `updater` to the item with `id` and re-sorts it; false if missing */
	update(id: string, updater: (item: T) => void): boolean {
		const item = this.dict[id]

		if (!item) {
			return false
		}

		updater(item)

		// the key may have changed, so re-position the item
		this.removeFromArray(id)
		this.insertSorted(item)

		return true
	}

	get(id: string): T | undefined {
		return this.dict[id]
	}

	delete(item: T): boolean {
		return this.deleteById(this.idGetter(item))
	}

	deleteById(id: string): boolean {
		if (!this.dict[id]) {
			return false
		}

		delete this.dict[id]
		this.removeFromArray(id)

		return true
	}

	clear(): void {
		this.array.splice(0, this.array.length)

		for (const key of Object.keys(this.dict)) {
			delete this.dict[key]
		}
	}

	/** a new collection with the same ordering holding only the matching items */
	filter(predicate: (item: T) => boolean): KeyedDB<T, K> {
		const db = new KeyedDB<T, K>(this.comparable, this.idGetter)

		for (const item of this.array) {
			if (predicate(item)) {
				db.insertSorted(item)
			}
		}

		return db
	}

	all(): T[] {
		return [...this.array]
	}

	toJSON(): T[] {
		return this.array
	}
}
