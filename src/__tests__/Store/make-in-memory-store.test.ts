import { makeInMemoryStore } from '../../Store/make-in-memory-store'
import type { WAMessage } from '../../Types'

const CHAT = '12345@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'

const msg = (remoteJid: string, id: string, messageStubParameters?: string[]): WAMessage =>
	({
		key: { remoteJid, fromMe: false, id },
		message: { conversation: 'hola' },
		messageStubParameters
	}) as unknown as WAMessage

const seed = (store: ReturnType<typeof makeInMemoryStore>, messages: WAMessage[]) => {
	// minimal event emitter stand-in: capture handlers registered via bind
	const handlers: Record<string, (arg: never) => void> = {}
	const ev = {
		on: (event: string, handler: (arg: never) => void) => {
			handlers[event] = handler
		},
		emit: () => undefined
	}
	store.bind(ev as never)
	handlers['messages.upsert']!({ messages, type: 'notify' } as never)
	return handlers
}

describe('makeInMemoryStore PDO aliases', () => {
	it('loadMessageById finds a message across chats', async () => {
		const store = makeInMemoryStore()
		seed(store, [msg(CHAT, 'AAA111'), msg(GROUP, 'BBB222')])

		expect((await store.loadMessageById('BBB222'))?.key.remoteJid).toBe(GROUP)
		expect(await store.loadMessageById('NOPE')).toBeUndefined()
	})

	it('registerPdoAlias resolves both directions', async () => {
		const store = makeInMemoryStore()
		seed(store, [msg(CHAT, '3EB0RESEND1')])
		store.registerPdoAlias('ORIGINAL1', '3EB0RESEND1')

		expect((await store.loadMessage(CHAT, 'ORIGINAL1'))?.key.id).toBe('3EB0RESEND1')
		expect((await store.loadMessageById('ORIGINAL1'))?.key.id).toBe('3EB0RESEND1')
	})

	it('learns the alias from messageStubParameters on upsert', async () => {
		const store = makeInMemoryStore()
		seed(store, [msg(CHAT, 'ORIGINAL2', ['3EB0RESEND2']), msg(CHAT, '3EB0RESEND2')])

		expect((await store.loadMessageById('ORIGINAL2'))?.key.id).toBe('ORIGINAL2')
		// reverse: a store holding only the original resolves the resend id
		const store2 = makeInMemoryStore()
		seed(store2, [msg(CHAT, 'ORIGINAL3', ['3EB0RESEND3'])])
		expect((await store2.loadMessage(CHAT, '3EB0RESEND3'))?.key.id).toBe('ORIGINAL3')
	})

	it('ignores empty or self aliases', async () => {
		const store = makeInMemoryStore()
		seed(store, [msg(CHAT, 'AAA111')])
		store.registerPdoAlias('AAA111', 'AAA111')
		store.registerPdoAlias('', 'AAA111')

		expect((await store.loadMessageById('AAA111'))?.key.id).toBe('AAA111')
	})
})
