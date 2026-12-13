import { jest } from '@jest/globals'
// vía Utils/index: importar airich directo tropieza con el ciclo
// airich <-> airich-sections que ya trae el repo
import { AIRich, hasAIRichMediaPrimitive, stripAIRichUnifiedResponse } from '../../Utils/index'

const makeClient = () => ({ relayMessage: jest.fn(async () => 'relayed') })

describe('hasAIRichMediaPrimitive', () => {
	it('finds media primitives nested in sections', () => {
		expect(hasAIRichMediaPrimitive([{ view_model: { primitives: [{ __typename: 'GenAIImagePrimitive' }] } }])).toBe(
			true
		)
		expect(
			hasAIRichMediaPrimitive([{ view_model: { primitive: { __typename: 'GenAIMarkdownTextUXPrimitive' } } }])
		).toBe(false)
	})
})

describe('stripAIRichUnifiedResponse', () => {
	it('drops unifiedResponse without mutating the full message', () => {
		const message = {
			richResponseMessage: {
				messageType: 1,
				submessages: [{ messageType: 2 }],
				unifiedResponse: { data: 'base64' }
			}
		}
		const stripped = stripAIRichUnifiedResponse(message)

		expect(stripped.richResponseMessage.unifiedResponse).toBeUndefined()
		expect(stripped.richResponseMessage.submessages).toEqual([{ messageType: 2 }])
		expect(message.richResponseMessage.unifiedResponse).toEqual({ data: 'base64' })
	})

	it('also strips inside the forwarded wrapper', () => {
		const message = {
			botForwardedMessage: {
				message: { richResponseMessage: { submessages: [], unifiedResponse: { data: 'base64' } } }
			}
		}
		const stripped = stripAIRichUnifiedResponse(message)

		expect(stripped.botForwardedMessage.message.richResponseMessage.unifiedResponse).toBeUndefined()
		expect(message.botForwardedMessage.message.richResponseMessage.unifiedResponse).toEqual({ data: 'base64' })
	})
})

describe('AIRich.send', () => {
	it('sends a GenAI media card without unifiedResponse first, then the full edit', async () => {
		const client = makeClient()
		const rich = new AIRich(client)
		rich.addSection(
			AIRich.newLayout('Single', { __typename: 'GenAIImagePrimitive', image: { url: 'https://example.com/a.jpg' } })
		)

		await rich.send('test-group@g.us')

		expect(client.relayMessage).toHaveBeenCalledTimes(2)
		const [firstJid, firstMessage] = client.relayMessage.mock.calls[0] as unknown as [string, any, any]
		expect(firstJid).toBe('test-group@g.us')
		expect(firstMessage.richResponseMessage.unifiedResponse).toBeUndefined()
		expect(firstMessage.richResponseMessage.submessages).toBeDefined()

		const [, editMessage, editOptions] = client.relayMessage.mock.calls[1] as unknown as [string, any, any]
		const edited = editMessage.protocolMessage.editedMessage
		expect(editMessage.protocolMessage.type).toBe(14)
		expect(edited.richResponseMessage.unifiedResponse.data).toBeTruthy()
		expect(editOptions.additionalAttributes).toEqual({ edit: '1' })
	})

	it('keeps the full first stanza for a text-only card', async () => {
		const client = makeClient()
		const rich = new AIRich(client)
		rich.addText('hola')

		await rich.send('test-group@g.us')

		expect(client.relayMessage).toHaveBeenCalledTimes(2)
		const [, firstMessage] = client.relayMessage.mock.calls[0] as unknown as [string, any, any]
		expect(firstMessage.richResponseMessage.unifiedResponse.data).toBeTruthy()
	})

	it('does not strip for primitives outside Elaina RICH_MEDIA_TYPENAMES (e.g. GenAIVideoPrimitive)', async () => {
		const client = makeClient()
		const rich = new AIRich(client)
		rich.addSection(AIRich.newLayout('Single', { __typename: 'GenAIVideoPrimitive' }))

		await rich.send('test-group@g.us')

		expect(client.relayMessage).toHaveBeenCalledTimes(2)
		const [, firstMessage] = client.relayMessage.mock.calls[0] as unknown as [string, any, any]
		expect(firstMessage.richResponseMessage.unifiedResponse.data).toBeTruthy()
	})

	it('sends only once when bypassDownload is off', async () => {
		const client = makeClient()
		const rich = new AIRich(client)
		rich.addSection(AIRich.newLayout('Single', { __typename: 'GenAIVideoPrimitive' }))

		await rich.send('test-group@g.us', { bypassDownload: false })

		expect(client.relayMessage).toHaveBeenCalledTimes(1)
		const [, firstMessage] = client.relayMessage.mock.calls[0] as unknown as [string, any, any]
		expect(firstMessage.richResponseMessage.unifiedResponse.data).toBeTruthy()
	})
})

describe('AIRich.sendEdit', () => {
	it("relays with additionalAttributes edit: '1', preserving other attributes", async () => {
		const client = makeClient()
		const rich = new AIRich(client)
		rich.addText('editado')

		await rich.sendEdit('test-group@g.us', 'MSG1', { additionalAttributes: { category: 'peer' } })

		expect(client.relayMessage).toHaveBeenCalledTimes(1)
		const [, , options] = client.relayMessage.mock.calls[0] as unknown as [string, any, any]
		expect(options.additionalAttributes).toEqual({ category: 'peer', edit: '1' })
	})
})
