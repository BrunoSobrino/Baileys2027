import { rewriteVoipCapabilityByte } from '../../Voip/signaling.js'

describe('rewriteVoipCapabilityByte', () => {
	it('rewrites a trailing 0x07 to 0x13 without touching other bytes', () => {
		const children = [
			{ tag: 'audio', content: undefined },
			{ tag: 'capability', content: Uint8Array.from([0x01, 0x02, 0x07]) }
		]
		const result = rewriteVoipCapabilityByte(children)
		expect(result).toEqual({ found: true, length: 3, lastByte: 0x07, rewritten: true })
		expect(Array.from(children[1]!.content as Uint8Array)).toEqual([0x01, 0x02, 0x13])
	})

	it('leaves an already current capability untouched', () => {
		const content = Uint8Array.from([0x01, 0x13])
		const result = rewriteVoipCapabilityByte([{ tag: 'capability', content }])
		expect(result).toEqual({ found: true, length: 2, lastByte: 0x13, rewritten: false })
		expect(content).toEqual(Uint8Array.from([0x01, 0x13]))
	})

	it('reports a missing capability child', () => {
		const result = rewriteVoipCapabilityByte([{ tag: 'audio', content: undefined }])
		expect(result).toEqual({ found: false, length: 0, lastByte: null, rewritten: false })
	})

	it('does not rewrite non-binary capability content', () => {
		const result = rewriteVoipCapabilityByte([{ tag: 'capability', content: 'text' }])
		expect(result).toEqual({ found: true, length: 0, lastByte: null, rewritten: false })
	})
})
