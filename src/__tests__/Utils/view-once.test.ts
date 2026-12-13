import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { readViewOnce } from '../../Utils/view-once'

const mediaKey = Buffer.alloc(32, 1)

const imageMessage = (extra: Record<string, unknown> = {}) => ({
	mimetype: 'image/jpeg',
	caption: 'hola',
	mediaKey,
	directPath: '/v/test.enc',
	url: 'https://example.com/test.enc',
	...extra
})

const makeConn = () => {
	const ev = new EventEmitter()
	const conn: any = {
		ev,
		requestPlaceholderResend: jest.fn(async () => 'pdo-id'),
		downloadMediaMessage: jest.fn(async () => Buffer.from('media-bytes'))
	}
	return { conn, ev }
}

describe('readViewOnce', () => {
	it('downloads immediately when the quoted message already has media', async () => {
		const { conn } = makeConn()
		const quoted: any = {
			key: { id: 'ORIGINAL1', remoteJid: 'chat@g.us', fromMe: false },
			message: { viewOnceMessage: { message: { imageMessage: imageMessage() } } }
		}

		const result = await readViewOnce(conn, quoted)

		expect(result.buffer?.toString()).toBe('media-bytes')
		expect(result.mediaType).toBe('image')
		expect(result.mimetype).toBe('image/jpeg')
		expect(result.caption).toBe('hola')
		expect(conn.requestPlaceholderResend).not.toHaveBeenCalled()
		expect(conn.ev.listenerCount('messages.upsert')).toBe(0)
	})

	it('unwraps viewOnceMessageV2 (and ephemeral around it)', async () => {
		const { conn } = makeConn()
		const quoted: any = {
			key: { id: 'ORIGINAL2', remoteJid: 'chat@g.us', fromMe: false },
			message: {
				ephemeralMessage: {
					message: { viewOnceMessageV2: { message: { videoMessage: imageMessage({ mimetype: 'video/mp4' }) } } }
				}
			}
		}

		const result = await readViewOnce(conn, quoted)

		expect(result.buffer?.toString()).toBe('media-bytes')
		expect(result.mediaType).toBe('video')
		expect(result.mimetype).toBe('video/mp4')
	})

	it('without mediaKey waits for the PDO resend event and downloads it (no store)', async () => {
		const { conn, ev } = makeConn()
		const quoted: any = {
			key: { id: 'ORIGINAL3', remoteJid: 'chat@g.us', fromMe: false },
			message: { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } } }
		}

		const promise = readViewOnce(conn, quoted, { timeoutMs: 5_000 })
		// dejar que registre listeners y pida el reenvío
		await new Promise(resolve => setTimeout(resolve, 10))
		expect(conn.requestPlaceholderResend).toHaveBeenCalledWith(quoted.key)

		// evento ajeno: no debe resolver
		ev.emit('messages.upsert', {
			messages: [{ key: { id: 'OTHER', remoteJid: 'chat@g.us' }, message: { imageMessage: imageMessage() } }],
			type: 'notify'
		})
		// reenvío PDO: id nuevo 3EB0… y el id original en messageStubParameters
		ev.emit('messages.upsert', {
			messages: [
				{
					key: { id: '3EB0ABCDEF0123456789', remoteJid: 'chat@g.us', fromMe: false },
					message: { viewOnceMessageV2: { message: { imageMessage: imageMessage() } } },
					messageStubParameters: ['ORIGINAL3']
				}
			],
			type: 'notify'
		})

		const result = await promise
		expect(result.buffer?.toString()).toBe('media-bytes')
		expect(result.message.key.id).toBe('3EB0ABCDEF0123456789')
		expect(ev.listenerCount('messages.upsert')).toBe(0)
		expect(ev.listenerCount('messages.update')).toBe(0)
	})

	it('correlates by the 3EB0 alias the placeholder already carries, via messages.update', async () => {
		const { conn, ev } = makeConn()
		const quoted: any = {
			key: { id: 'ORIGINAL4', remoteJid: 'chat@g.us', fromMe: false },
			message: { viewOnceMessage: { message: { imageMessage: { mimetype: 'image/jpeg' } } } },
			messageStubParameters: ['3EB0FEDCBA9876543210']
		}

		const promise = readViewOnce(conn, quoted, { timeoutMs: 5_000 })
		await new Promise(resolve => setTimeout(resolve, 10))
		ev.emit('messages.update', [
			{
				key: { id: '3EB0FEDCBA9876543210', remoteJid: 'chat@g.us', fromMe: false },
				update: { message: { viewOnceMessage: { message: { imageMessage: imageMessage() } } } }
			}
		])

		const result = await promise
		expect(result.buffer?.toString()).toBe('media-bytes')
		expect(ev.listenerCount('messages.upsert')).toBe(0)
		expect(ev.listenerCount('messages.update')).toBe(0)
	})

	it('uses the store when it already has the full message', async () => {
		const { conn } = makeConn()
		const quoted: any = {
			key: { id: 'ORIGINAL5', remoteJid: 'chat@g.us', fromMe: false },
			message: { viewOnceMessage: { message: { imageMessage: { mimetype: 'image/jpeg' } } } }
		}
		const stored: any = {
			key: { id: '3EB0STORED', remoteJid: 'chat@g.us', fromMe: false },
			message: { viewOnceMessage: { message: { imageMessage: imageMessage() } } }
		}
		const store = { loadMessageById: jest.fn(async () => stored) }

		const result = await readViewOnce(conn, quoted, { store })

		expect(store.loadMessageById).toHaveBeenCalledWith('ORIGINAL5')
		expect(result.buffer?.toString()).toBe('media-bytes')
		expect(conn.requestPlaceholderResend).not.toHaveBeenCalled()
	})

	it('returns buffer null on timeout and removes its listeners', async () => {
		const { conn, ev } = makeConn()
		const quoted: any = {
			key: { id: 'ORIGINAL6', remoteJid: 'chat@g.us', fromMe: false },
			message: { viewOnceMessageV2Extension: { message: { imageMessage: { mimetype: 'image/jpeg' } } } }
		}

		const result = await readViewOnce(conn, quoted, { timeoutMs: 30 })

		expect(result.buffer).toBeNull()
		expect(result.message).toBe(quoted)
		expect(result.mediaType).toBe('image')
		expect(conn.requestPlaceholderResend).toHaveBeenCalledTimes(1)
		expect(ev.listenerCount('messages.upsert')).toBe(0)
		expect(ev.listenerCount('messages.update')).toBe(0)
	})
})
