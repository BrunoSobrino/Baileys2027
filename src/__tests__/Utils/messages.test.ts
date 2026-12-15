import { proto } from '../../../WAProto/index.js'
import {
	applyGroupAddressingToOwnProtocolMessage,
	generateWAMessage,
	generateWAMessageFromContent,
	toProtocolMessageKey
} from '../../Utils/messages'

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

const ME_PN = '5215500000000@s.whatsapp.net'
const ME_LID = '123456789012345@lid'
const GROUP = '120363000000000000@g.us'

describe('edit/revoke participant addressing', () => {
	it('rewrites an own MESSAGE_EDIT participant from PN to LID in a lid group', () => {
		const message: proto.IMessage = {
			protocolMessage: {
				key: { remoteJid: GROUP, fromMe: true, id: 'ABC', participant: ME_PN },
				editedMessage: { extendedTextMessage: { text: 'editado' } },
				type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
			}
		}
		const applied = applyGroupAddressingToOwnProtocolMessage(message, {
			addressingMode: 'lid',
			meId: ME_PN,
			meLid: ME_LID
		})
		expect(applied).toBe(ME_LID)
		expect(message.protocolMessage?.key?.participant).toBe(ME_LID)
	})

	it('rewrites an own REVOKE participant from LID to PN in a pn group and fills a missing one', () => {
		const message: proto.IMessage = {
			protocolMessage: {
				key: { remoteJid: GROUP, fromMe: true, id: 'ABC', participant: ME_LID },
				type: proto.Message.ProtocolMessage.Type.REVOKE
			}
		}
		applyGroupAddressingToOwnProtocolMessage(message, { addressingMode: 'pn', meId: ME_PN, meLid: ME_LID })
		expect(message.protocolMessage?.key?.participant).toBe(ME_PN)

		const missing: proto.IMessage = {
			protocolMessage: {
				key: { remoteJid: GROUP, fromMe: true, id: 'ABC' },
				type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
			}
		}
		applyGroupAddressingToOwnProtocolMessage(missing, { addressingMode: 'lid', meId: ME_PN, meLid: ME_LID })
		expect(missing.protocolMessage?.key?.participant).toBe(ME_LID)
	})

	it('does not touch an admin REVOKE of someone else message', () => {
		const other = '5215599999999@s.whatsapp.net'
		const message: proto.IMessage = {
			protocolMessage: {
				key: { remoteJid: GROUP, fromMe: false, id: 'ABC', participant: other },
				type: proto.Message.ProtocolMessage.Type.REVOKE
			}
		}
		const applied = applyGroupAddressingToOwnProtocolMessage(message, {
			addressingMode: 'lid',
			meId: ME_PN,
			meLid: ME_LID
		})
		expect(applied).toBeUndefined()
		expect(message.protocolMessage?.key?.participant).toBe(other)
	})

	it('normalizes the quoted participant inside editedMessage when quoting oneself', () => {
		const message: proto.IMessage = {
			protocolMessage: {
				key: { remoteJid: GROUP, fromMe: true, id: 'ABC', participant: ME_PN },
				editedMessage: {
					extendedTextMessage: {
						text: 'editado',
						contextInfo: { participant: ME_PN, stanzaId: 'QUOTED1' }
					}
				},
				type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
			}
		}
		applyGroupAddressingToOwnProtocolMessage(message, { addressingMode: 'lid', meId: ME_PN, meLid: ME_LID })
		expect(message.protocolMessage?.editedMessage?.extendedTextMessage?.contextInfo?.participant).toBe(ME_LID)
	})

	it('toProtocolMessageKey drops local-only fields that do not travel in the proto', () => {
		expect(
			toProtocolMessageKey({
				remoteJid: GROUP,
				fromMe: true,
				id: 'ABC',
				participant: '123456789012345:2@lid',
				participantAlt: ME_PN,
				addressingMode: 'lid'
			})
		).toEqual({ remoteJid: GROUP, fromMe: true, id: 'ABC', participant: ME_LID })
	})
})

describe('generateWAMessage edit/delete content', () => {
	const options = { userJid: ME_PN, userLid: ME_LID, upload: async () => ({}) as never }

	it('keeps contextInfo inside editedMessage, not on the protocolMessage', async () => {
		const msg = await generateWAMessage(
			GROUP,
			{
				text: 'editado',
				edit: { remoteJid: GROUP, fromMe: true, id: 'ABC', participant: ME_PN, participantAlt: ME_LID },
				contextInfo: { stanzaId: 'QUOTED1', participant: ME_PN, quotedMessage: { conversation: 'hola' } }
			},
			options as never
		)
		const protocol = msg.message?.protocolMessage
		expect(protocol?.type).toBe(proto.Message.ProtocolMessage.Type.MESSAGE_EDIT)
		expect(protocol?.key).toEqual({ remoteJid: GROUP, fromMe: true, id: 'ABC', participant: ME_PN })
		expect((protocol as Record<string, unknown>)?.contextInfo).toBeUndefined()
		const edited = protocol?.editedMessage?.extendedTextMessage
		expect(edited?.text).toBe('editado')
		expect(edited?.contextInfo?.stanzaId).toBe('QUOTED1')
		expect(edited?.contextInfo?.quotedMessage?.conversation).toBe('hola')
		// y sobrevive a la serialización proto
		const roundTrip = proto.Message.decode(proto.Message.encode(msg.message!).finish())
		expect(roundTrip.protocolMessage?.editedMessage?.extendedTextMessage?.contextInfo?.stanzaId).toBe('QUOTED1')
	})

	it('puts the quoted contextInfo inside editedMessage when using the quoted option', async () => {
		const msg = await generateWAMessage(
			GROUP,
			{ text: 'editado', edit: { remoteJid: GROUP, fromMe: true, id: 'ABC', participant: ME_PN } },
			{
				...options,
				quoted: {
					key: { remoteJid: GROUP, fromMe: false, id: 'QUOTED1', participant: '5215599999999@s.whatsapp.net' },
					message: { conversation: 'hola' }
				}
			} as never
		)
		const protocol = msg.message?.protocolMessage
		expect((protocol as Record<string, unknown>)?.contextInfo).toBeUndefined()
		expect(protocol?.editedMessage?.extendedTextMessage?.contextInfo?.stanzaId).toBe('QUOTED1')
	})

	it('sanitizes the delete key to the proto shape', async () => {
		const msg = await generateWAMessage(
			GROUP,
			{ delete: { remoteJid: GROUP, fromMe: true, id: 'ABC', participant: ME_LID, participantAlt: ME_PN } },
			options as never
		)
		expect(msg.message?.protocolMessage?.type).toBe(proto.Message.ProtocolMessage.Type.REVOKE)
		expect(msg.message?.protocolMessage?.key).toEqual({
			remoteJid: GROUP,
			fromMe: true,
			id: 'ABC',
			participant: ME_LID
		})
	})

	it('returns the group participant inside key, mirrored outside, with the alternate form', async () => {
		const msg = await generateWAMessage(GROUP, { text: 'hola' }, options as never)
		expect(msg.key.participant).toBe(ME_PN)
		expect(msg.participant).toBe(ME_PN)
		expect(msg.key.participantAlt).toBe(ME_LID)
	})

	it('returns no participant in a private chat', async () => {
		const msg = await generateWAMessage('5215599999999@s.whatsapp.net', { text: 'hola' }, options as never)
		expect(msg.key.participant).toBeFalsy()
		expect(msg.participant).toBeFalsy()
		expect(msg.key.participantAlt).toBeUndefined()
	})
})
