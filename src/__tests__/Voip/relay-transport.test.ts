import { getAlternateRelayPort } from '../../Voip/relay-transport'

describe('getAlternateRelayPort', () => {
	it('alternates the original relay port with the web relay port', () => {
		expect(getAlternateRelayPort(3478)).toBe(3480)
		expect(getAlternateRelayPort(3480)).toBe(3478)
	})

	it('maps any other listed port to the web relay port', () => {
		expect(getAlternateRelayPort(12345)).toBe(3480)
	})
})
