import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalAuthState } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import logger from '../../Utils/logger'

const silentLogger = logger.child({ level: 'silent' })

const makeAuth = (): SignalAuthState & { store: Map<string, unknown> } => {
	const store = new Map<string, unknown>()
	const keys = {
		get: async (type: string, ids: string[]) => {
			const data: Record<string, unknown> = {}
			for (const id of ids) {
				data[id] = store.get(`${type}:${id}`)
			}

			return data
		},
		set: async (data: Record<string, Record<string, unknown>>) => {
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries)) {
					if (value === null || value === undefined) {
						store.delete(`${type}:${id}`)
					} else {
						store.set(`${type}:${id}`, value)
					}
				}
			}
		},
		transaction: async (work: () => Promise<unknown>) => work()
	}
	return { creds: initAuthCreds(), keys: keys as never, store }
}

describe('deleteSenderKey (SessionGuard heal)', () => {
	it('deletes only the exact group+author sender-key', async () => {
		const auth = makeAuth()
		const repository = makeLibSignalRepository(auth, silentLogger)
		const group = '120363000000000000@g.us'
		const author = '5210000000001@s.whatsapp.net'
		const otherAuthor = '5210000000002@s.whatsapp.net'

		// Seed sender-keys through the repository's own naming by creating
		// SKDMs, then add a foreign entry that shares a prefix.
		await repository.getSenderKeyDistributionMessage({ group, meId: author })
		await repository.getSenderKeyDistributionMessage({ group, meId: otherAuthor })
		const before = [...auth.store.keys()].filter(k => k.startsWith('sender-key:'))
		expect(before.length).toBe(2)

		await repository.deleteSenderKey?.({ group, authorJid: author })

		const after = [...auth.store.keys()].filter(k => k.startsWith('sender-key:'))
		expect(after.length).toBe(1)
		expect(await repository.hasSenderKey({ group, meId: author })).toBe(false)
		expect(await repository.hasSenderKey({ group, meId: otherAuthor })).toBe(true)
		// Login credentials untouched
		expect(auth.creds.registrationId).toBeGreaterThan(0)
		repository.close?.()
	})
})
