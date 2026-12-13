import { generateWAMessageFromContent } from '../../Utils/messages'

const quote = (jid: string, quotedKey: Record<string, unknown>) =>
	generateWAMessageFromContent(jid, { extendedTextMessage: { text: 'respuesta' } }, {
		userJid: 'me@s.whatsapp.net',
		quoted: {
			key: { id: 'QUOTED1', fromMe: false, ...quotedKey },
			message: { conversation: 'hola' }
		}
	} as never).message?.extendedTextMessage?.contextInfo

describe('generateWAMessageFromContent quoting', () => {
	it('omits remoteJid when quoting in the same chat', () => {
		const contextInfo = quote('peer@s.whatsapp.net', { remoteJid: 'peer@s.whatsapp.net' })
		expect(contextInfo?.stanzaId).toBe('QUOTED1')
		expect(contextInfo?.remoteJid).toBeUndefined()
	})

	it('omits remoteJid when the quoted chat is the LID form of the target PN chat', () => {
		const contextInfo = quote('peer@s.whatsapp.net', {
			remoteJid: 'peer@lid',
			remoteJidAlt: 'peer@s.whatsapp.net'
		})
		expect(contextInfo?.remoteJid).toBeUndefined()
	})

	it('omits remoteJid when the quoted chat is the PN form of the target LID chat', () => {
		const contextInfo = quote('peer@lid', {
			remoteJid: 'peer@s.whatsapp.net',
			remoteJidAlt: 'peer@lid'
		})
		expect(contextInfo?.remoteJid).toBeUndefined()
	})

	it('keeps remoteJid when quoting a message from another chat', () => {
		const contextInfo = quote('peer@s.whatsapp.net', {
			remoteJid: 'group@g.us',
			remoteJidAlt: 'other@s.whatsapp.net'
		})
		expect(contextInfo?.remoteJid).toBe('group@g.us')
	})
})
