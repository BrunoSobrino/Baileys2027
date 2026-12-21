import { buildVoipStartCallError, VOIP_TC_TOKEN_WAIT_MS, waitForVoipTcToken } from '../../Voip/index.js'
import { sanitizeVoipPeerDeviceList } from '../../Voip/signaling.js'
import { jidDecode } from '../../WABinary/index.js'

describe('waitForVoipTcToken', () => {
	it('waits up to about 8s by default, not the old 1.5s', () => {
		expect(VOIP_TC_TOKEN_WAIT_MS).toBe(8000)
	})

	it('returns a cached token immediately', async () => {
		const token = Buffer.from('cached')
		await expect(waitForVoipTcToken(Promise.resolve(token), 5000)).resolves.toBe(token)
	})

	it('keeps waiting for a token that arrives after the old cutoff', async () => {
		const token = Buffer.from('late')
		const ensure = new Promise<Buffer>(resolve => setTimeout(() => resolve(token), 40))
		await expect(waitForVoipTcToken(ensure, 500)).resolves.toBe(token)
	})

	it('returns null when no token arrives within the wait', async () => {
		const ensure = new Promise<Buffer>(resolve => setTimeout(() => resolve(Buffer.from('too-late')), 200))
		await expect(waitForVoipTcToken(ensure, 20)).resolves.toBeNull()
	})

	it('treats an empty token as missing', async () => {
		await expect(waitForVoipTcToken(Promise.resolve(Buffer.alloc(0)), 5000)).resolves.toBeNull()
	})
})

describe('sanitizeVoipPeerDeviceList', () => {
	it('keeps only devices of the peer LID, device 0 first', () => {
		expect(sanitizeVoipPeerDeviceList('1001@lid', ['1001:2@lid', '1001:5@lid', '1001:2@lid'], jidDecode)).toEqual([
			'1001:0@lid',
			'1001:2@lid',
			'1001:5@lid'
		])
	})

	it('drops foreign users, PN devices and garbage instead of forcing them to LID', () => {
		expect(
			sanitizeVoipPeerDeviceList(
				'1001@lid',
				['2002:0@lid', '1001:0@s.whatsapp.net', 'basura', '1001:abc@lid', '', '1001:3@lid'],
				jidDecode
			)
		).toEqual(['1001:0@lid', '1001:3@lid'])
	})

	it('returns empty when nothing is valid so the caller can fall back to device 0', () => {
		expect(sanitizeVoipPeerDeviceList('1001@lid', ['2002:0@lid'], jidDecode)).toEqual([])
		expect(sanitizeVoipPeerDeviceList('1001@lid', ['1001@lid'], jidDecode)).toEqual(['1001:0@lid'])
	})

	it('rejects a non-user peer', () => {
		expect(sanitizeVoipPeerDeviceList('1001@g.us', ['1001:0@g.us'], jidDecode)).toEqual([])
	})
})

describe('buildVoipStartCallError', () => {
	it('names the missing TC token as probable cause of 70008, masked', () => {
		const err = buildVoipStartCallError(70008, { hasTcToken: false, deviceCount: 2 })
		expect(err.status).toBe(70008)
		expect(err.hasTcToken).toBe(false)
		expect(err.deviceCount).toBe(2)
		expect(err.message).toContain('70008')
		expect(err.message).toContain('sin TC token')
		expect(err.message).not.toContain('@')
	})

	it('points at the device list when a token was present', () => {
		const err = buildVoipStartCallError(70008, { hasTcToken: true, deviceCount: 3 })
		expect(err.message).toContain('dispositivos/LID')
		expect(err.message).not.toContain('@')
	})
})
