import { resolveGroupCallMode } from '../../Voip/index.js'

describe('resolveGroupCallMode', () => {
	it('defaults to a ringing group call', () => {
		expect(resolveGroupCallMode({})).toEqual({ isLightWeight: false, lobbyEntryType: 0 })
	})

	it('maps voiceChat to the lightweight engine mode', () => {
		expect(resolveGroupCallMode({ voiceChat: true })).toEqual({ isLightWeight: true, lobbyEntryType: 0 })
	})

	it('passes lobbyEntryType through and ignores invalid values', () => {
		expect(resolveGroupCallMode({ voiceChat: true, lobbyEntryType: 2 })).toEqual({
			isLightWeight: true,
			lobbyEntryType: 2
		})
		expect(resolveGroupCallMode({ lobbyEntryType: Number.NaN })).toEqual({
			isLightWeight: false,
			lobbyEntryType: 0
		})
	})
})
