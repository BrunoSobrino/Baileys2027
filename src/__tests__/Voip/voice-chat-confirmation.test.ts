import { EventEmitter } from 'node:events'
import {
	buildVoipVoiceChatError,
	CallState,
	VOIP_VOICE_CHAT_CONFIRM_TIMEOUT_MS,
	waitForVoipVoiceChatConfirmation
} from '../../Voip/index.js'
import { SignalingBridge } from '../../Voip/signaling.js'

class FakeCall extends EventEmitter {
	state: number = CallState.Calling
}

const ackOk = Promise.resolve({ error: null, type: 'offer' })

describe('waitForVoipVoiceChatConfirmation', () => {
	it('resolves only with a clean ack and Active together', async () => {
		const call = new FakeCall()
		const confirmation = waitForVoipVoiceChatConfirmation(call as never, ackOk, 1000)
		let settled = false
		void confirmation.then(() => {
			settled = true
		})
		await Promise.resolve()
		expect(settled).toBe(false)
		call.state = CallState.Active
		call.emit('connected')
		await expect(confirmation).resolves.toBeUndefined()
	})

	it('rejects with the ack code when the server refuses the offer (412)', async () => {
		const call = new FakeCall()
		const confirmation = waitForVoipVoiceChatConfirmation(
			call as never,
			Promise.resolve({ error: '412', type: 'offer' }),
			1000
		)
		await expect(confirmation).rejects.toMatchObject({ ackError: '412', timedOut: false, confirmed: false })
		await expect(confirmation).rejects.toThrow(/ack 412/)
	})

	it('rejects on ack error even if Active arrived first', async () => {
		const call = new FakeCall()
		call.state = CallState.Active
		const confirmation = waitForVoipVoiceChatConfirmation(
			call as never,
			Promise.resolve({ error: '412', type: 'offer' }),
			1000
		)
		await expect(confirmation).rejects.toMatchObject({ ackError: '412', confirmed: false })
	})

	it('watchdog rejects when Active never arrives despite a clean ack', async () => {
		const call = new FakeCall()
		const confirmation = waitForVoipVoiceChatConfirmation(call as never, ackOk, 30)
		await expect(confirmation).rejects.toMatchObject({ ackError: null, timedOut: true, confirmed: false })
	})

	it('rejects when the call ends before confirmation', async () => {
		const call = new FakeCall()
		const confirmation = waitForVoipVoiceChatConfirmation(call as never, ackOk, 1000)
		call.emit('ended', 'remote_end')
		await expect(confirmation).rejects.toMatchObject({ confirmed: false })
		await expect(confirmation).rejects.toThrow(/terminó antes/)
	})

	it('removes its listeners after settling', async () => {
		const call = new FakeCall()
		const confirmation = waitForVoipVoiceChatConfirmation(call as never, ackOk, 1000)
		call.emit('connected')
		await confirmation
		expect(call.listenerCount('connected')).toBe(0)
		expect(call.listenerCount('ended')).toBe(0)
	})

	it('has a sane default timeout', () => {
		expect(VOIP_VOICE_CHAT_CONFIRM_TIMEOUT_MS).toBeGreaterThanOrEqual(10000)
		expect(VOIP_VOICE_CHAT_CONFIRM_TIMEOUT_MS).toBeLessThanOrEqual(60000)
	})
})

describe('buildVoipVoiceChatError', () => {
	it('carries no identifiers, only the ack code', () => {
		const err = buildVoipVoiceChatError({ ackError: '412' })
		expect(err.message).not.toMatch(/@/)
		expect(err.confirmed).toBe(false)
	})
})

describe('SignalingBridge.waitForOfferAck', () => {
	it('resolves timedOut instead of hanging when no ack arrives', async () => {
		const bridge = new SignalingBridge({ sock: {} })
		await expect(bridge.waitForOfferAck('call-a', 20)).resolves.toMatchObject({ timedOut: true, error: null })
	})

	it('resolves pending waiters as timedOut on disconnect', async () => {
		const bridge = new SignalingBridge({ sock: {} })
		const waiting = bridge.waitForOfferAck('call-b', 60000)
		bridge.attachEngine(null)
		await expect(waiting).resolves.toMatchObject({ timedOut: true })
	})
})
