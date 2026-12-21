import { getAlternateRelayPort, isValidIceUfrag } from '../../Voip/relay-transport'

describe('getAlternateRelayPort', () => {
	it('alternates the original relay port with the web relay port', () => {
		expect(getAlternateRelayPort(3478)).toBe(3480)
		expect(getAlternateRelayPort(3480)).toBe(3478)
	})

	it('maps any other listed port to the web relay port', () => {
		expect(getAlternateRelayPort(12345)).toBe(3480)
	})
})

describe('isValidIceUfrag', () => {
	it('accepts ICE ufrags of 4 to 256 ICE characters', () => {
		expect(isValidIceUfrag('abcd')).toBe(true)
		expect(isValidIceUfrag('a'.repeat(256))).toBe(true)
		expect(isValidIceUfrag('Ab3+/xYz')).toBe(true)
	})

	it('rejects missing, short, overlong or non-ICE ufrags', () => {
		expect(isValidIceUfrag(undefined)).toBe(false)
		expect(isValidIceUfrag('')).toBe(false)
		expect(isValidIceUfrag('abc')).toBe(false)
		expect(isValidIceUfrag('a'.repeat(257))).toBe(false)
		expect(isValidIceUfrag('bad ufrag!')).toBe(false)
	})
})
