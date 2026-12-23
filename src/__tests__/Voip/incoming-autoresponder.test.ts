import { normalizeVoipIncomingDecision, parseVoipIncomingOffer } from '../../Voip/index'

describe('parseVoipIncomingOffer', () => {
	it('extracts callId, peer and video flag from an offer node', () => {
		const incoming = parseVoipIncomingOffer({
			tag: 'call',
			attrs: { from: 'peer@lid' },
			content: [
				{
					tag: 'offer',
					attrs: { 'call-id': 'ABC123', participant: 'peer:0@lid' },
					content: [
						{ tag: 'audio', attrs: {} },
						{ tag: 'video', attrs: {} }
					]
				}
			]
		})
		expect(incoming).toEqual({ callId: 'ABC123', peerJid: 'peer:0@lid', isVideo: true })
	})

	it('returns null for non-offer stanzas and incomplete offers', () => {
		expect(
			parseVoipIncomingOffer({
				tag: 'call',
				attrs: { from: 'peer@lid' },
				content: [{ tag: 'transport', attrs: { 'call-id': 'ABC123' } }]
			})
		).toBeNull()
		expect(
			parseVoipIncomingOffer({ tag: 'call', attrs: {}, content: [{ tag: 'offer', attrs: {}, content: [] }] })
		).toBeNull()
		expect(parseVoipIncomingOffer(null)).toBeNull()
	})
})

describe('normalizeVoipIncomingDecision', () => {
	it('accepts the string shorthands', () => {
		expect(normalizeVoipIncomingDecision('accept').action).toBe('accept')
		expect(normalizeVoipIncomingDecision('reject').action).toBe('reject')
		expect(normalizeVoipIncomingDecision('ignore').action).toBe('ignore')
	})

	it('keeps call options and mic flag from the object form', () => {
		const decision = normalizeVoipIncomingDecision({
			action: 'accept',
			playlist: ['https://example.invalid/tts.mp3'],
			durationMs: 60000,
			endWhenQueueEmpty: false,
			isMicEnabled: false
		})
		expect(decision.action).toBe('accept')
		expect(decision.isMicEnabled).toBe(false)
		expect(decision.opts.playlist).toEqual(['https://example.invalid/tts.mp3'])
		expect(decision.opts.durationMs).toBe(60000)
		expect(decision.opts.endWhenQueueEmpty).toBe(false)
	})

	it('defaults anything unknown to ignore', () => {
		expect(normalizeVoipIncomingDecision(undefined).action).toBe('ignore')
		expect(normalizeVoipIncomingDecision(null).action).toBe('ignore')
		expect(normalizeVoipIncomingDecision({ action: 'bogus' } as never).action).toBe('ignore')
	})
})
