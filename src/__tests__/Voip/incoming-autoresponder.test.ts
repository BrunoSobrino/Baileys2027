import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import {
	buildVoipIncomingStanza,
	buildVoipIncomingVariant,
	normalizePeerPlatform,
	normalizeVoipIncomingDecision,
	parseVoipIncomingOffer,
	VoipClient
} from '../../Voip/index'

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

const offerNode = (callId = 'CALL1') => ({
	tag: 'call',
	attrs: { from: 'peer@lid' },
	content: [
		{ tag: 'offer', attrs: { 'call-id': callId, participant: 'peer:0@lid' }, content: [{ tag: 'audio', attrs: {} }] }
	]
})
const childNode = (tag: string, callId = 'CALL1') => ({
	tag: 'call',
	attrs: { from: 'peer@lid' },
	content: [{ tag, attrs: { 'call-id': callId } }]
})
const receiptNode = (callId = 'CALL1') => ({
	tag: 'receipt',
	attrs: { from: 'peer@lid' },
	content: [{ tag: 'offer', attrs: { 'call-id': callId } }]
})

const makeClient = (handler: any, extra: any = {}) => {
	const ws = new EventEmitter()
	const order: string[] = []
	const engine = {
		isInitialized: () => true,
		acceptCall: jest.fn(() => 0),
		endCall: jest.fn()
	}
	const signaling = {
		processIncomingCall: jest.fn(async (node: any) => {
			order.push(node.content[0].tag)
		}),
		processIncomingReceipt: jest.fn(() => order.push('receipt')),
		waitForTerminateAck: jest.fn(async () => null)
	}
	const client: any = new VoipClient({ socket: { ws }, onIncomingCall: handler, ...extra })
	client._engine = engine
	client._signaling = signaling
	client._bindSocketHandlers()
	return { client, ws, order, engine, signaling }
}

const tick = () => new Promise(r => setTimeout(r, 10))

describe('incoming session ordering', () => {
	it('ingests offer first, then transport/receipt, and accepts after ReceivedCall', async () => {
		let release!: (v: any) => void
		const { client, ws, order, engine } = makeClient(() => new Promise(r => (release = r)))
		ws.emit('CB:call', offerNode())
		ws.emit('CB:call', childNode('transport'))
		ws.emit('CB:receipt', receiptNode())
		await tick()
		expect(order).toEqual(['offer', 'transport', 'receipt'])
		expect(client.pendingIncomingCall?.callId).toBe('CALL1')
		client._handleCallEvent(16, JSON.stringify({ call_id: 'CALL1', call_info: { call_state: 3 } }))
		release({ action: 'accept', playlist: ['x.mp3'], durationMs: 60000 })
		await tick()
		expect(engine.acceptCall).toHaveBeenCalledTimes(1)
		expect(client.activeCall?.callId).toBe('CALL1')
		expect(client.pendingIncomingCall).toBeNull()
	})

	it('does not accept if terminate arrives while deciding', async () => {
		let release!: (v: any) => void
		const { client, ws, engine } = makeClient(() => new Promise(r => (release = r)))
		ws.emit('CB:call', offerNode())
		ws.emit('CB:call', childNode('terminate'))
		await tick()
		release('accept')
		await tick()
		expect(engine.acceptCall).not.toHaveBeenCalled()
		expect(client.activeCall).toBeNull()
		expect(client.pendingIncomingCall).toBeNull()
	})

	it('ignore cleans locally without terminate, reject sends terminate', async () => {
		const a = makeClient(async () => 'ignore')
		a.ws.emit('CB:call', offerNode())
		await tick()
		expect(a.engine.endCall).toHaveBeenCalledWith(0, false)
		const b = makeClient(async () => 'reject')
		b.ws.emit('CB:call', offerNode())
		await tick()
		expect(b.engine.endCall).toHaveBeenCalledWith(0, true)
	})

	it('duplicate offer is not ingested twice', async () => {
		const { ws, order } = makeClient(async () => 'ignore')
		ws.emit('CB:call', offerNode())
		ws.emit('CB:call', offerNode())
		await tick()
		expect(order).toEqual(['offer'])
	})
})

describe('normalizePeerPlatform', () => {
	it('keeps the stanza platform text and never yields NaN', () => {
		expect(normalizePeerPlatform('android')).toBe('android')
		expect(normalizePeerPlatform('iphone')).toBe('iphone')
		expect(normalizePeerPlatform(Number('android'))).toBe('0')
		expect(normalizePeerPlatform('')).toBe('0')
		expect(normalizePeerPlatform(undefined)).toBe('0')
	})
})

describe('incoming not ready cleanup', () => {
	it('does not accept or announce when the engine never reaches ReceivedCall', async () => {
		const onAccepted = jest.fn()
		const { client, ws, engine } = makeClient(async () => ({ action: 'accept', onAccepted }), {
			incomingReadyTimeoutMs: 30
		})
		ws.emit('CB:call', offerNode())
		await new Promise(r => setTimeout(r, 80))
		expect(engine.acceptCall).not.toHaveBeenCalled()
		expect(onAccepted).not.toHaveBeenCalled()
		expect(engine.endCall).toHaveBeenCalledWith(0, false)
		expect(client.activeCall).toBeNull()
		expect(client.pendingIncomingCall).toBeNull()
	})
})

describe('buildVoipIncomingStanza', () => {
	it('wraps the decrypted offer in the full call stanza', () => {
		const child: any = {
			tag: 'offer',
			attrs: { 'call-id': 'CALL1' },
			content: [{ tag: 'enc', attrs: {}, content: new Uint8Array(32) }]
		}
		const stanza = buildVoipIncomingStanza(
			{
				tag: 'call',
				attrs: { from: 'peer@lid', version: '2', platform: 'android', id: 'STANZA1' },
				content: [child]
			} as any,
			child
		)
		expect(stanza.tag).toBe('call')
		expect(stanza.attrs).toEqual({ from: 'peer@lid', version: '2', platform: 'android', id: 'STANZA1' })
		expect(stanza.content).toEqual([child])
	})
})

describe('buildVoipIncomingVariant', () => {
	const node: any = {
		tag: 'call',
		attrs: { from: 'peer@lid', version: '2.26.49.97', platform: 'android', id: 'S1', notify: 'x', e: '0', t: '123' },
		content: []
	}
	const child: any = {
		tag: 'offer',
		attrs: { 'call-id': 'CALL1', 'call-creator': 'peer@lid', caller_pn: '521111@s.whatsapp.net' },
		content: [
			{ tag: 'audio', attrs: { enc: 'opus', rate: '16000' } },
			{ tag: 'enc', attrs: { v: '2', type: 'msg', count: '0' }, content: new Uint8Array(32) }
		]
	}

	it('variant 1 is the full stanza, variant 4 the bare offer child', () => {
		expect(buildVoipIncomingVariant(node, child, 1).tag).toBe('call')
		expect(buildVoipIncomingVariant(node, child, 4).tag).toBe('offer')
	})

	it('variant 5 strips enc attrs without mutating the original', () => {
		const stanza: any = buildVoipIncomingVariant(node, child, 5)
		const enc = stanza.content[0].content.find((c: any) => c.tag === 'enc')
		expect(enc.attrs).toEqual({})
		expect(child.content[1].attrs.type).toBe('msg')
	})

	it('variant 6 keeps only minimal parent attrs', () => {
		const stanza: any = buildVoipIncomingVariant(node, child, 6)
		expect(Object.keys(stanza.attrs).sort()).toEqual(['from', 'id', 'platform', 'version'])
	})
})

describe('incoming offer variant retry', () => {
	it('reingests variants until ReceivedCall, then accepts', async () => {
		const { client, ws, engine, signaling } = makeClient(async () => 'accept', {
			incomingReadyTimeoutMs: 600
		})
		const tried: number[] = []
		;(signaling as any).reingestIncomingOffer = jest.fn(async (_callId: string, _engine: any, variant: number) => {
			tried.push(variant)
			if (variant === 3) {
				client._handleCallEvent(16, JSON.stringify({ call_id: 'CALL1', call_info: { call_state: 3 } }))
			}

			return true
		})
		ws.emit('CB:call', offerNode())
		await new Promise(r => setTimeout(r, 500))
		expect(tried).toEqual([2, 3])
		expect(engine.acceptCall).toHaveBeenCalledTimes(1)
		expect(client.activeCall?.callId).toBe('CALL1')
	})
})
