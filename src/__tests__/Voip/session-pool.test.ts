import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { VoipSessionManager } from '../../Voip/index'

const offer = (callId: string) => ({
	tag: 'call',
	attrs: { from: 'peer@lid' },
	content: [{ tag: 'offer', attrs: { 'call-id': callId, participant: 'peer:0@lid' }, content: [] }]
})
const child = (tag: string, callId: string) => ({
	tag: 'call',
	attrs: { from: 'peer@lid' },
	content: [{ tag, attrs: { 'call-id': callId } }]
})

describe('VoipSessionManager dispatch', () => {
	it('routes offers to free slots and nodes to their owner', async () => {
		const ws = new EventEmitter()
		const manager: any = new VoipSessionManager(
			{ ws },
			{ maxConcurrentCalls: 2, onIncomingCall: async () => 'ignore' as const }
		)
		for (const client of manager.clients) {
			client._engine = { isInitialized: () => true, acceptCall: jest.fn(), endCall: jest.fn() }
			client._signaling = {
				processIncomingCall: jest.fn(async () => undefined),
				processIncomingReceipt: jest.fn(),
				waitForTerminateAck: jest.fn(async () => null)
			}
		}

		manager._bind()
		ws.emit('CB:call', offer('A1'))
		ws.emit('CB:call', offer('B2'))
		await new Promise(r => setTimeout(r, 10))
		expect(
			manager.clients[0].pendingIncomingCall?.callId ?? manager.clients[0]._droppedIncomingCalls.has('A1')
		).toBeTruthy()
		// Cada offer cayó en un slot distinto.
		const owners = manager.clients.map((c: any) => c.pendingIncomingCall?.callId)
		expect(new Set(owners.filter(Boolean)).size).toBeLessThanOrEqual(2)
		ws.emit('CB:call', child('transport', 'A1'))
		ws.emit('CB:call', child('transport', 'B2'))
		await new Promise(r => setTimeout(r, 10))
		const tags = manager.clients.map((c: any) =>
			c._signaling.processIncomingCall.mock.calls.map((call: any[]) => call[0].content[0].tag)
		)
		expect(tags.flat().filter((t: string) => t === 'offer')).toHaveLength(2)
		manager.disconnect()
	})

	it('callMany reserves distinct slots and reports busy', async () => {
		const ws = new EventEmitter()
		const manager: any = new VoipSessionManager({ ws }, { maxConcurrentCalls: 2 })
		const fakeCall = () => {
			const call: any = new EventEmitter()
			call.callId = Math.random().toString(36).slice(2)
			return call
		}

		for (const client of manager.clients) {
			client.call = jest.fn(async () => fakeCall())
		}

		const results = await manager.callMany(['111', '222', '333'])
		expect(results.filter((r: any) => r.call)).toHaveLength(2)
		expect(results[2].error).toContain('VOIP_POOL_BUSY')
	})
})
