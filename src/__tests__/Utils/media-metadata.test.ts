import { getAudioDuration, getVideoMetadata, isAnimatedWebp } from '../../Utils/media-metadata'

const box = (type: string, payload: Buffer): Buffer => {
	const header = Buffer.alloc(8)
	header.writeUInt32BE(payload.length + 8, 0)
	header.write(type, 4, 'latin1')
	return Buffer.concat([header, payload])
}

const mvhd = (timescale: number, duration: number): Buffer => {
	const payload = Buffer.alloc(20)
	payload.writeUInt32BE(timescale, 12)
	payload.writeUInt32BE(duration, 16)
	return box('mvhd', payload)
}

const tkhd = (width: number, height: number, rotated = false): Buffer => {
	const payload = Buffer.alloc(84)
	const matrixOffset = 40
	if (!rotated) {
		payload.writeInt32BE(0x10000, matrixOffset)
		payload.writeInt32BE(0x10000, matrixOffset + 16)
	}

	payload.writeUInt32BE(width * 0x10000, matrixOffset + 36)
	payload.writeUInt32BE(height * 0x10000, matrixOffset + 40)
	return box('tkhd', payload)
}

const trak = (handler: string, width = 640, height = 360, rotated = false): Buffer => {
	const hdlrPayload = Buffer.alloc(12)
	hdlrPayload.write(handler, 8, 'latin1')
	return box('trak', Buffer.concat([tkhd(width, height, rotated), box('mdia', box('hdlr', hdlrPayload))]))
}

const mp4 = (tracks: Buffer[]): Buffer =>
	Buffer.concat([
		box('ftyp', Buffer.from('isom0000', 'latin1')),
		box('moov', Buffer.concat([mvhd(1000, 5500), ...tracks]))
	])

describe('getAudioDuration', () => {
	it('reads WAV duration from the data chunk and byte rate', async () => {
		const fmt = Buffer.alloc(16)
		fmt.writeUInt32LE(8000, 8)
		const riff = Buffer.concat([
			Buffer.from('RIFF', 'latin1'),
			Buffer.alloc(4),
			Buffer.from('WAVE', 'latin1'),
			Buffer.from('fmt ', 'latin1'),
			Buffer.from([16, 0, 0, 0]),
			fmt,
			Buffer.from('data', 'latin1'),
			Buffer.from([0x80, 0x3e, 0, 0]),
			Buffer.alloc(16000)
		])
		await expect(getAudioDuration(riff)).resolves.toBe(2)
	})

	it('counts AMR frames at 20ms each', async () => {
		const frame = Buffer.alloc(13)
		const amr = Buffer.concat([Buffer.from('#!AMR\n', 'latin1'), ...Array.from({ length: 50 }, () => frame)])
		await expect(getAudioDuration(amr)).resolves.toBe(1)
	})

	it('reads FLAC sample rate and total samples', async () => {
		const flac = Buffer.alloc(26)
		flac.write('fLaC', 0, 'latin1')
		flac[18] = 44100 >> 12
		flac[19] = (44100 >> 4) & 0xff
		flac[20] = (44100 & 0xf) << 4
		flac.writeUInt32BE(44100, 22)
		await expect(getAudioDuration(flac)).resolves.toBe(1)
	})

	it('reads MP4/M4A duration from mvhd', async () => {
		await expect(getAudioDuration(mp4([trak('soun')]))).resolves.toBe(5.5)
	})

	it('returns undefined for unknown data', async () => {
		await expect(getAudioDuration(Buffer.from('not audio'))).resolves.toBeUndefined()
	})
})

describe('getVideoMetadata', () => {
	it('reads seconds and dimensions from moov', async () => {
		await expect(getVideoMetadata(mp4([trak('vide', 1280, 720)]))).resolves.toEqual({
			seconds: 6,
			width: 1280,
			height: 720
		})
	})

	it('swaps dimensions for rotated video', async () => {
		await expect(getVideoMetadata(mp4([trak('vide', 1280, 720, true)]))).resolves.toEqual({
			seconds: 6,
			width: 720,
			height: 1280
		})
	})

	it('returns undefined without moov', async () => {
		await expect(getVideoMetadata(Buffer.from('not a video'))).resolves.toBeUndefined()
	})
})

describe('isAnimatedWebp', () => {
	const webp = (chunkType: string, payload: Buffer): Buffer => {
		const chunk = Buffer.alloc(8)
		chunk.write(chunkType, 0, 'latin1')
		chunk.writeUInt32LE(payload.length, 4)
		return Buffer.concat([
			Buffer.from('RIFF', 'latin1'),
			Buffer.alloc(4),
			Buffer.from('WEBP', 'latin1'),
			chunk,
			payload
		])
	}

	it('detects ANIM chunks', () => {
		expect(isAnimatedWebp(webp('ANIM', Buffer.alloc(6)))).toBe(true)
	})

	it('detects the VP8X animation flag', () => {
		expect(isAnimatedWebp(webp('VP8X', Buffer.from([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0])))).toBe(true)
	})

	it('rejects still WebP', () => {
		expect(isAnimatedWebp(webp('VP8 ', Buffer.alloc(10)))).toBe(false)
	})
})
