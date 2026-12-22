import { jest } from '@jest/globals'
import { ActiveCall } from '../../Voip/index.js'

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

// Colgado explícito: ended solo tras ack del terminate.
