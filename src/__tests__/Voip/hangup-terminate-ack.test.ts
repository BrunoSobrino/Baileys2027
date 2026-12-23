import { jest } from '@jest/globals'
import { ActiveCall } from '../../Voip/index.js'
import { SignalingBridge } from '../../Voip/signaling.js'

const fakeEngine = () => ({ endCall: jest.fn() }) as any

describe('ActiveCall hangup', () => {
	it('does not emit ended until the terminate ack arrives', async () => {
		const engine = fakeEngine()
		const call = new ActiveCall('CALLID', engine)
		let resolveAck: () => void = () => {}

		call._terminateWaiter = () =>
			new Promise<void>(resolve => {
				resolveAck = resolve
			})

		const ended = jest.fn()
		call.once('ended', ended)
		call.end()
		expect(engine.endCall).toHaveBeenCalledWith(0, true)
		// El worker aún no emitió/ackeó el terminate: nada de ended,
		// así el caller no desconecta ni mata el motor antes de tiempo.
		await new Promise(resolve => setTimeout(resolve, 30))
		expect(ended).not.toHaveBeenCalled()
		resolveAck()
		await new Promise(resolve => setTimeout(resolve, 30))
		expect(ended).toHaveBeenCalledWith('local_end')
	})

	it('ends immediately when there is no terminate waiter', () => {
		const call = new ActiveCall('CALLID', fakeEngine())
		const ended = jest.fn()
		call.once('ended', ended)
		call.hangUp()
		expect(ended).toHaveBeenCalledWith('local_end')
	})

	it('registers the terminate ack wait before calling endCall', async () => {
		const order: string[] = []
		const engine = { endCall: jest.fn(() => order.push('endCall')) } as any
		const call = new ActiveCall('CALLID', engine)
		call._terminateWaiter = () => {
			order.push('waiter')
			return Promise.resolve()
		}

		call.end()
		expect(order).toEqual(['waiter', 'endCall'])
		await new Promise(resolve => setTimeout(resolve, 10))
	})

	it('does not force end on the local endCall echo while ending', async () => {
		jest.useFakeTimers()
		try {
			const call = new ActiveCall('CALLID', fakeEngine())
			call._terminateWaiter = () => new Promise<void>(() => {})
			const ended = jest.fn()
			call.once('ended', ended)
			call.end()
			// Evento 38 del motor tras endCall: eco local, no fin remoto.
			call._remoteEndDuringEnding()
			expect(ended).not.toHaveBeenCalled()
			jest.advanceTimersByTime(1499)
			expect(ended).not.toHaveBeenCalled()
			jest.advanceTimersByTime(1)
			expect(ended).toHaveBeenCalledWith('local_end')
		} finally {
			jest.useRealTimers()
		}
	})

	it('ignores repeated end calls while hanging up', async () => {
		const engine = fakeEngine()
		const call = new ActiveCall('CALLID', engine)
		call._terminateWaiter = () => new Promise<void>(() => {})
		call.end()
		call.end()
		expect(engine.endCall).toHaveBeenCalledTimes(1)
		call._forceEnd('remote_end')
	})
})

describe('SignalingBridge terminate ack', () => {
	it('does not reuse a terminate ack received before the wait', async () => {
		const bridge = new SignalingBridge({ sock: {} as any }) as any
		// Ack de un terminate previo a conectar: sin waiter, se descarta.
		bridge._notifyTerminateAck('CALLID', { error: null, type: 'terminate' })
		let resolved = false
		const wait = bridge.waitForTerminateAck('CALLID', 5000).then(() => {
			resolved = true
		})
		await new Promise(resolve => setTimeout(resolve, 30))
		expect(resolved).toBe(false)
		bridge._notifyTerminateAck('CALLID', { error: null, type: 'terminate' })
		await wait
		expect(resolved).toBe(true)
	})
})

// Colgado explícito: ended solo tras ack del terminate final.
