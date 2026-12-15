import P from 'pino'
import { UsernameMappingStore } from '../../Signal/username-mapping'
import type { SignalKeyStoreWithTransaction } from '../../Types'

const logger = P({ level: 'silent' })

const makeKeys = () => {
	const data = new Map<string, string>()
	const keys: SignalKeyStoreWithTransaction = {
		async get(type, ids) {
			const result: { [id: string]: string } = {}
			for (const id of ids) {
				const value = data.get(`${type}:${id}`)
				if (value !== undefined) {
					result[id] = value
				}
			}

			return result as never
		},
		async set(updates) {
			for (const [type, entries] of Object.entries(updates)) {
				for (const [id, value] of Object.entries(entries || {})) {
					const key = `${type}:${id}`
					if (value === null) {
						data.delete(key)
					} else {
						data.set(key, value as string)
					}
				}
			}
		},
		async transaction(work) {
			return work()
		},
		isInTransaction: () => false
	}
	return { keys, data }
}

describe('UsernameMappingStore', () => {
	it('stores and looks up both directions, case-insensitively', async () => {
		const { keys } = makeKeys()
		const store = new UsernameMappingStore(keys, logger)
		await store.storeUsernameMappings([{ lid: '123:4@lid', username: '@Alice' }])

		await expect(store.getLIDForUsername('alice')).resolves.toBe('123@lid')
		await expect(store.getUsernameForLID('123:4@lid')).resolves.toBe('Alice')
		await expect(store.getUsernameForLID('999@lid')).resolves.toBeNull()
	})

	it('persists across store instances and preserves hosted LIDs', async () => {
		const { keys } = makeKeys()
		await new UsernameMappingStore(keys, logger).storeUsernameMappings([{ lid: '123@hosted.lid', username: 'alice' }])

		const second = new UsernameMappingStore(keys, logger)
		await expect(second.getLIDForUsername('alice')).resolves.toBe('123@hosted.lid')
		await expect(second.getUsernamesForLIDs(['123@hosted.lid'])).resolves.toEqual([
			{ lid: '123@hosted.lid', username: 'alice' }
		])
	})

	it('removes stale mappings when a username changes or moves', async () => {
		const { keys } = makeKeys()
		const store = new UsernameMappingStore(keys, logger)
		await store.storeUsernameMappings([{ lid: '123@lid', username: 'alice' }])
		await store.storeUsernameMappings([{ lid: '123@lid', username: 'alice_new' }])
		await expect(store.getLIDForUsername('alice')).resolves.toBeNull()

		await store.storeUsernameMappings([{ lid: '456@lid', username: 'alice_new' }])
		await expect(store.getUsernameForLID('123@lid')).resolves.toBeNull()
		await expect(store.getLIDForUsername('alice_new')).resolves.toBe('456@lid')
	})

	it('supports batch lookups and removal', async () => {
		const { keys } = makeKeys()
		const store = new UsernameMappingStore(keys, logger)
		await store.storeUsernameMappings([
			{ lid: '1@lid', username: 'carol' },
			{ lid: '2@lid', username: 'dave' }
		])

		await expect(store.getLIDsForUsernames(['carol', 'missing', 'dave'])).resolves.toEqual([
			{ lid: '1@lid', username: 'carol' },
			{ lid: '2@lid', username: 'dave' }
		])
		await store.removeUsernameMappings(['1:2@lid'])
		await expect(store.getLIDForUsername('carol')).resolves.toBeNull()
	})

	it('rejects non-LID identities and invalid usernames', async () => {
		const { keys, data } = makeKeys()
		const store = new UsernameMappingStore(keys, logger)
		await store.storeUsernameMappings([
			{ lid: '628123@s.whatsapp.net', username: 'alice' },
			{ lid: '789@lid', username: 'ab' }
		])

		expect(data.size).toBe(0)
		await expect(store.getLIDForUsername('alice')).resolves.toBeNull()
	})
})
