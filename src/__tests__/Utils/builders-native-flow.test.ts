import { Button, handleNativeFlow, resolveNativeFlowButtons } from '../../Utils/builders'
import { checkNativeFlowButtons, getNativeFlowNameByButtonName, NATIVE_FLOW_NAMES } from '../../Utils/native-flow'

describe('resolveNativeFlowButtons raw forms', () => {
	it('resolves raw single_select with title and sections', () => {
		const [button] = resolveNativeFlowButtons([
			{ name: 'single_select', title: 'Abrir menú', sections: [{ title: 'A', rows: [{ title: 'Ping', id: '.ping' }] }] }
		])
		expect(button?.name).toBe('single_select')
		expect(JSON.parse(button?.buttonParamsJson || '{}')).toEqual({
			title: 'Abrir menú',
			sections: [{ title: 'A', rows: [{ title: 'Ping', description: '', id: '.ping' }] }]
		})
	})

	it('resolves raw quick_reply with displayText', () => {
		const [button] = resolveNativeFlowButtons([{ name: 'quick_reply', displayText: 'Ping', id: '.ping' }])
		expect(button?.name).toBe('quick_reply')
		expect(JSON.parse(button?.buttonParamsJson || '{}')).toEqual({ display_text: 'Ping', id: '.ping' })
	})

	it('serializes named params buttons', () => {
		const [button] = resolveNativeFlowButtons([
			{ name: 'cta_copy', params: { display_text: 'Copiar', copy_code: 'X' } }
		])
		expect(button?.name).toBe('cta_copy')
		expect(JSON.parse(button?.buttonParamsJson || '{}')).toEqual({ display_text: 'Copiar', copy_code: 'X' })
	})
})

describe('handleNativeFlow', () => {
	it('builds valid interactive content with offer shorthand', async () => {
		const sent: any[] = []
		const sock = {
			user: { id: '123@s.whatsapp.net' },
			sendMessage: async (jid: string, content: any, opts: any) => {
				sent.push({ jid, content, opts })
				return { key: { id: '1' } }
			}
		}
		await handleNativeFlow(sock, '456@s.whatsapp.net', {
			text: 'Panel',
			footer: 'Mystic',
			offerText: 'Dashboard',
			offerUrl: 'https://example.com',
			offerCode: 'MYSTIC',
			offerExpiration: 1893456000,
			nativeFlow: [
				{
					name: 'single_select',
					title: 'Abrir menú',
					sections: [{ title: 'A', rows: [{ title: 'Ping', id: '.ping' }] }]
				}
			]
		})
		const content = sent[0].content
		expect(content.nativeFlow).toBeUndefined()
		expect(content.interactive.body).toBe('Panel')
		expect(content.interactive.offer).toEqual({
			text: 'Dashboard',
			url: 'https://example.com',
			copyCode: 'MYSTIC',
			expirationTime: 1893456000
		})
		expect(content.interactive.nativeFlow.buttons[0].name).toBe('single_select')
	})
})

describe('Button limited time offer and single_select degradation', () => {
	const client = { user: { id: '123@s.whatsapp.net' }, relayMessage: async () => {} }

	it('stores limited_time_offer with expiration_time in seconds', () => {
		const card = new Button(client)
			.setBody('Panel')
			.setLimitedTimeOffer({ text: 'Dashboard', copyCode: 'MYSTIC', expirationTime: 1893456000000 })
			.select('Abrir menú', [{ title: 'A', rows: [{ title: 'Ping', id: '.ping' }] }])
			.toCard()
		const params = JSON.parse(card.nativeFlowMessage.messageParamsJson)
		expect(params.limited_time_offer).toEqual({
			text: 'Dashboard',
			url: '',
			copy_code: 'MYSTIC',
			expiration_time: 1893456000
		})
	})

	it('accepts a bare expiration number in seconds or milliseconds', () => {
		const fromSeconds = new Button(client).setLimitedTimeOffer(1893456000).toCard()
		const fromMs = new Button(client).setLimitedTimeOffer(1893456000000).toCard()
		expect(JSON.parse(fromSeconds.nativeFlowMessage.messageParamsJson).limited_time_offer.expiration_time).toBe(
			1893456000
		)
		expect(JSON.parse(fromMs.nativeFlowMessage.messageParamsJson).limited_time_offer.expiration_time).toBe(1893456000)
	})

	it('does not degrade single_select to listMessage when an offer is set', async () => {
		const msg = await new Button(client)
			.setBody('Panel')
			.setLimitedTimeOffer({ text: 'Dashboard', expirationTime: 1893456000 })
			.select('Abrir menú', [{ title: 'A', rows: [{ title: 'Ping', id: '.ping' }] }])
			.build('456@s.whatsapp.net')
		expect(msg.message?.listMessage).toBeFalsy()
		expect(msg.message?.interactiveMessage?.nativeFlowMessage?.buttons?.[0]?.name).toBe('single_select')
		const params = JSON.parse(msg.message?.interactiveMessage?.nativeFlowMessage?.messageParamsJson || '{}')
		expect(params.limited_time_offer.expiration_time).toBe(1893456000)
	})

	it('still degrades a plain single_select to listMessage', async () => {
		const msg = await new Button(client)
			.setTitle('Menú')
			.setBody('Elige')
			.select('Abrir menú', [{ title: 'A', rows: [{ title: 'Ping', id: '.ping' }] }])
			.build('456@s.whatsapp.net')
		expect(msg.message?.listMessage?.buttonText).toBe('Abrir menú')
	})
})

describe('native-flow catalog', () => {
	it('includes single_select as a known web-supported flow', () => {
		expect(NATIVE_FLOW_NAMES).toContain('single_select')
		expect(getNativeFlowNameByButtonName('single_select')).toBe('single_select')
		expect(checkNativeFlowButtons([{ name: 'single_select' }]).ok).toBe(true)
	})
})
