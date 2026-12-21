import { isVoipLightweightOffer, summarizeVoipSignalingNode } from '../../Voip/signaling.js'

describe('isVoipLightweightOffer', () => {
	it('detects the voice-chat offer without destination or enc', () => {
		const children = ['audio', 'audio', 'net', 'silence', 'group_info'].map(tag => ({ tag }))
		expect(isVoipLightweightOffer(children)).toBe(true)
	})

	it('does not treat a ringing group offer as lightweight', () => {
		const children = ['privacy', 'audio', 'net', 'capability', 'destination', 'encopt'].map(tag => ({ tag }))
		expect(isVoipLightweightOffer(children)).toBe(false)
	})

	it('does not treat a 1:1 offer with enc as lightweight', () => {
		const children = ['privacy', 'audio', 'net', 'capability', 'enc', 'encopt'].map(tag => ({ tag }))
		expect(isVoipLightweightOffer(children)).toBe(false)
	})
})

describe('summarizeVoipSignalingNode', () => {
	it('summarizes group_info and silence without leaking identifier values', () => {
		const summary = summarizeVoipSignalingNode({
			tag: 'offer',
			attrs: { 'call-id': 'ABCDEF0123456789' },
			content: [
				{ tag: 'audio', attrs: {}, content: undefined },
				{ tag: 'silence', attrs: { type: '1' }, content: undefined },
				{
					tag: 'group_info',
					attrs: { jid: '120363000000000000@g.us', version: '2' },
					content: [{ tag: 'participant', attrs: {}, content: undefined }]
				}
			]
		})
		const text = JSON.stringify(summary)
		expect(text).not.toContain('120363')
		expect(text).not.toContain('ABCDEF')
		expect(summary.childTags).toEqual(['audio', 'silence', 'group_info'])
	})

	it('summarizes lightweight offer attrs and group_info users masked', () => {
		const summary = summarizeVoipSignalingNode({
			tag: 'offer',
			attrs: {
				'call-id': 'ABCDEF0123456789',
				'call-creator': 'creator@lid',
				'group-jid': '120363000000000000@g.us',
				lightweight: '1'
			},
			content: [
				{ tag: 'silence', attrs: { reason: 'lightweight' }, content: undefined },
				{
					tag: 'group_info',
					attrs: {},
					content: [
						{ tag: 'user', attrs: { jid: 'user-a@lid', state: 'connected' }, content: undefined },
						{ tag: 'user', attrs: { jid: 'user-b@lid', state: 'connected' }, content: undefined }
					]
				}
			]
		})
		const text = JSON.stringify(summary)
		expect(text).not.toContain('user-a')
		expect(text).not.toContain('120363')
		expect(text).not.toContain('ABCDEF')
		expect(summary.attrs).toMatchObject({ lightweight: '1' })
		const groupInfo = summary.group_info as {
			users: { count: number; attrKeys: string[]; attrs: Record<string, string[]> }
		}
		expect(groupInfo.users.count).toBe(2)
		expect(groupInfo.users.attrKeys).toEqual(expect.arrayContaining(['jid', 'state']))
		expect(groupInfo.users.attrs.state).toEqual(['connected'])
	})

	it('counts transport candidates by type without addresses', () => {
		const summary = summarizeVoipSignalingNode({
			tag: 'transport',
			attrs: {},
			content: [
				{ tag: 'candidate', attrs: { typ: 'relay' }, content: undefined },
				{ tag: 'candidate', attrs: { typ: 'host' }, content: undefined },
				{ tag: 'candidate', attrs: { typ: 'srflx' }, content: undefined },
				{ tag: 'candidate', attrs: { typ: 'relay' }, content: undefined }
			]
		})
		expect(summary.candidates).toEqual({ relay: 2, host: 1, srflx: 1 })
	})
})
