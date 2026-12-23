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

import { MediaPacketDeduper } from '../../Voip/relay-transport'

describe('MediaPacketDeduper', () => {
	it('drops exact media copies across relays within the window', () => {
		const deduper = new MediaPacketDeduper()
		const packet = new Uint8Array([0x80, 0x60, 1, 2, 3, 4])
		expect(deduper.shouldSend(packet, 1000)).toBe(true)
		expect(deduper.shouldSend(packet, 1010)).toBe(false)
		expect(deduper.shouldSend(packet, 1020)).toBe(false)
		expect(deduper.duplicatesDropped).toBe(2)
	})

	it('allows different media and the same packet after the window', () => {
		const deduper = new MediaPacketDeduper()
		expect(deduper.shouldSend(new Uint8Array([0x80, 0x60, 1]), 0)).toBe(true)
		expect(deduper.shouldSend(new Uint8Array([0x80, 0x60, 2]), 10)).toBe(true)
		expect(deduper.shouldSend(new Uint8Array([0x80, 0x60, 1]), 2000)).toBe(true)
	})

	it('never dedups STUN, each relay needs its allocate/bind', () => {
		const deduper = new MediaPacketDeduper()
		const stun = new Uint8Array([0x00, 0x03, 0, 0])
		expect(deduper.shouldSend(stun, 0)).toBe(true)
		expect(deduper.shouldSend(stun, 1)).toBe(true)
	})
})
