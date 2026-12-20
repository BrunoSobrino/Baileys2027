import { CallState, shouldForceEndOnCallState } from '../../Voip/index.js'
import { toVoipBareJid, toVoipCallDeviceJid } from '../../Voip/signaling.js'
import { jidDecode, jidEncode } from '../../WABinary/index.js'

describe('toVoipBareJid', () => {
	it('preserves the @call server of a group call route', () => {
		expect(toVoipBareJid('ABC123@call', jidDecode, jidEncode)).toBe('ABC123@call')
	})

	it('preserves the @g.us server of a group', () => {
		expect(toVoipBareJid('120363000000000000@g.us', jidDecode, jidEncode)).toBe('120363000000000000@g.us')
	})

	it('strips the device of user and LID jids keeping their server', () => {
		expect(toVoipBareJid('5215500000000:2@s.whatsapp.net', jidDecode, jidEncode)).toBe('5215500000000@s.whatsapp.net')
		expect(toVoipBareJid('1001:2@lid', jidDecode, jidEncode)).toBe('1001@lid')
	})
})

describe('toVoipCallDeviceJid', () => {
	it('does not add a device suffix to @call or @g.us routes', () => {
		expect(toVoipCallDeviceJid('ABC123@call', jidDecode)).toBe('ABC123@call')
		expect(toVoipCallDeviceJid('120363000000000000@g.us', jidDecode)).toBe('120363000000000000@g.us')
	})

	it('adds device 0 to bare user and LID jids', () => {
		expect(toVoipCallDeviceJid('5215500000000@s.whatsapp.net', jidDecode)).toBe('5215500000000:0@s.whatsapp.net')
		expect(toVoipCallDeviceJid('1001@lid', jidDecode)).toBe('1001:0@lid')
		expect(toVoipCallDeviceJid('1001:3@lid', jidDecode)).toBe('1001:3@lid')
	})
})

describe('shouldForceEndOnCallState', () => {
	it('does not end the call on the initial Idle state', () => {
		expect(shouldForceEndOnCallState(CallState.Idle, false)).toBe(false)
	})

	it('ends the call on Idle after a non-Idle state', () => {
		expect(shouldForceEndOnCallState(CallState.Idle, true)).toBe(true)
	})

	it('ends the call on Ending and ActiveElsewhere regardless', () => {
		expect(shouldForceEndOnCallState(CallState.Ending, false)).toBe(true)
		expect(shouldForceEndOnCallState(CallState.ActiveElsewhere, false)).toBe(true)
	})

	it('does not end the call on Calling, Preaccept or Active', () => {
		expect(shouldForceEndOnCallState(CallState.Calling, false)).toBe(false)
		expect(shouldForceEndOnCallState(CallState.PreacceptReceived, true)).toBe(false)
		expect(shouldForceEndOnCallState(CallState.Active, true)).toBe(false)
	})
})
