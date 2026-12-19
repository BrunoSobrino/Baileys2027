import { buildGroupCallParticipantArrays } from '../../Voip/index.js'

describe('buildGroupCallParticipantArrays', () => {
	it('keeps the three arrays aligned when some members have no resolved PN', () => {
		const arrays = buildGroupCallParticipantArrays([
			{ pn: '111@s.whatsapp.net', lid: '1001@lid', devices: ['1001:0@lid', '1001:2@lid'] },
			{ lid: '1002@lid', devices: ['1002:0@lid'] },
			{ pn: '333@s.whatsapp.net', lid: '1003@lid' }
		])

		expect(arrays.pnUserJids).toEqual(['111@s.whatsapp.net', '', '333@s.whatsapp.net'])
		expect(arrays.lidUserJids).toEqual(['1001@lid', '1002@lid', '1003@lid'])
		expect(arrays.deviceJidsCsv).toEqual(['1001:0@lid,1001:2@lid', '1002:0@lid', '1003:0@lid'])
		expect(arrays.pnUserJids).toHaveLength(arrays.lidUserJids.length)
		expect(arrays.deviceJidsCsv).toHaveLength(arrays.lidUserJids.length)
	})

	it('falls back to device 0 of the LID when discovery returns nothing', () => {
		const arrays = buildGroupCallParticipantArrays([{ lid: '2001@lid', devices: [] }])

		expect(arrays.deviceJidsCsv).toEqual(['2001:0@lid'])
	})

	it('returns empty arrays for no members', () => {
		expect(buildGroupCallParticipantArrays([])).toEqual({
			pnUserJids: [],
			lidUserJids: [],
			deviceJidsCsv: []
		})
	})
})
