import {
	orderVoipOfferChildren,
	resolveVoipDestinationRoute,
	resolveVoipOutboundPeerJid,
	resolveVoipOutboundRoute
} from '../../Voip/signaling.js'
import { jidDecode, jidEncode } from '../../WABinary/index.js'

describe('resolveVoipOutboundPeerJid', () => {
	it('keeps the WASM device so terminate and transport reach different devices', () => {
		const mapped = '1001:0@lid'
		// Al aceptar un dispositivo, el motor manda terminate al otro y
		// transport al aceptado: ninguno debe colapsar al mapeado.
		expect(resolveVoipOutboundPeerJid('1001:2@lid', mapped, jidDecode)).toBe('1001:2@lid')
		expect(resolveVoipOutboundPeerJid('1001:0@lid', mapped, jidDecode)).toBe('1001:0@lid')
	})

	it('falls back to the mapped peer only when the WASM peer has no device', () => {
		expect(resolveVoipOutboundPeerJid('1001@lid', '1001:2@lid', jidDecode)).toBe('1001:2@lid')
		expect(resolveVoipOutboundPeerJid('1001@lid', undefined, jidDecode)).toBe('1001@lid')
	})
})

describe('resolveVoipOutboundRoute', () => {
	it('routes non-offer stanzas to the concrete device, not the bare user', () => {
		expect(resolveVoipOutboundRoute('1001:2@lid', jidDecode)).toBe('1001:2@lid')
		expect(resolveVoipOutboundRoute('1001@lid', jidDecode)).toBe('1001:0@lid')
	})

	it('keeps @call routes without a device suffix', () => {
		expect(resolveVoipOutboundRoute('ABC123@call', jidDecode)).toBe('ABC123@call')
	})
})

describe('orderVoipOfferChildren', () => {
	it('orders offer children as the server expects', () => {
		const children = [
			{ tag: 'device-identity' },
			{ tag: 'destination' },
			{ tag: 'capability' },
			{ tag: 'audio' },
			{ tag: 'privacy' },
			{ tag: 'encopt' },
			{ tag: 'net' },
			{ tag: 'audio' }
		]
		expect(orderVoipOfferChildren(children).map(child => child.tag)).toEqual([
			'privacy',
			'audio',
			'audio',
			'net',
			'capability',
			'destination',
			'encopt',
			'device-identity'
		])
	})

	it('keeps unknown tags stable before destination', () => {
		const children = [{ tag: 'enc' }, { tag: 'desconocido' }, { tag: 'privacy' }]
		expect(orderVoipOfferChildren(children).map(child => child.tag)).toEqual(['privacy', 'desconocido', 'enc'])
	})
})

describe('resolveVoipDestinationRoute', () => {
	it('keeps the offer on the bare peer and group offer on @call', () => {
		expect(resolveVoipDestinationRoute('offer', '1001:0@lid', ['1001:2@lid'], '1001:0@lid', jidDecode, jidEncode)).toBe(
			'1001@lid'
		)
		expect(resolveVoipDestinationRoute('offer', 'ABC123@call', [], 'ABC123@call', jidDecode, jidEncode)).toBe(
			'ABC123@call'
		)
	})

	it('routes terminate to the destination device, not the bare user', () => {
		// Tras el accept, destination trae el dispositivo que no aceptó;
		// el pelón golpeaba la llamada aceptada y nunca llegaba a activa.
		expect(
			resolveVoipDestinationRoute('terminate', '1001@lid', ['1001:2@lid'], '1001:0@lid', jidDecode, jidEncode)
		).toBe('1001:2@lid')
		expect(resolveVoipDestinationRoute('terminate', '1001@lid', [], '1001:0@lid', jidDecode, jidEncode)).toBe(
			'1001:0@lid'
		)
	})
})
