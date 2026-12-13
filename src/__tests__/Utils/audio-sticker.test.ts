import { execFile } from 'child_process'
import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import { proto } from '../../../WAProto/index.js'
import {
	ANIMATED_STICKER_MAX_BYTES,
	ANIMATED_STICKER_MAX_SECONDS,
	buildAudioStickerMessage,
	buildVideoToWebpOptions,
	prepareAudioStickerMessage,
	videoToWebpProfiles
} from '../../Utils/audio-sticker'

const execFileAsync = promisify(execFile)

const stickerMessage = {
	url: 'https://example.com/sticker.enc',
	directPath: '/v/sticker',
	mediaKey: Buffer.alloc(32, 1),
	mimetype: 'image/webp',
	fileSha256: Buffer.alloc(32, 2),
	fileEncSha256: Buffer.alloc(32, 3),
	fileLength: 123,
	isAnimated: true
}

const audioMessage = {
	url: 'https://example.com/audio.enc',
	directPath: '/v/audio',
	mediaKey: Buffer.alloc(32, 4),
	mimetype: 'audio/ogg; codecs=opus',
	fileSha256: Buffer.alloc(32, 5),
	fileEncSha256: Buffer.alloc(32, 6),
	fileLength: 456,
	seconds: 3,
	ptt: true,
	viewOnce: true
}

describe('buildAudioStickerMessage', () => {
	it('builds the full payload: wrapper, emoji, mediaDomainInfo and messageSecret', () => {
		const payload = buildAudioStickerMessage({ ...stickerMessage }, { ...audioMessage })
		const sticker = payload.audioStickerMessage.message.stickerMessage

		expect(payload.messageContextInfo.messageSecret).toHaveLength(32)
		expect(sticker.emojis).toBe('🔊')
		expect(sticker.contextInfo?.mediaDomainInfo).toEqual({
			mediaKeyDomain: proto.MediaKeyDomain.MEDIA_KEY_DOMAIN_E2EE,
			e2EeMediaKey: stickerMessage.mediaKey
		})
		expect(sticker.audioMessage?.contextInfo?.mediaDomainInfo).toEqual({
			mediaKeyDomain: proto.MediaKeyDomain.MEDIA_KEY_DOMAIN_E2EE,
			e2EeMediaKey: audioMessage.mediaKey
		})
	})

	it('keeps a provided emoji and secret, and does not mutate its inputs', () => {
		const sticker = { ...stickerMessage, emojis: '🎵' }
		const audio = { ...audioMessage }
		const secret = Buffer.alloc(32, 9)
		const payload = buildAudioStickerMessage(sticker, audio, { messageSecret: secret })

		expect(payload.audioStickerMessage.message.stickerMessage.emojis).toBe('🎵')
		expect(payload.messageContextInfo.messageSecret).toBe(secret)
		expect(sticker).not.toHaveProperty('audioMessage')
		expect(audio).not.toHaveProperty('contextInfo')
	})

	it('throws without both messages', () => {
		expect(() => buildAudioStickerMessage(undefined as never, audioMessage)).toThrow(
			'buildAudioStickerMessage needs stickerMessage and audioMessage'
		)
	})
})

describe('prepareAudioStickerMessage reuse', () => {
	// sin upload en options: si intentara re-subir, prepareWAMessageMedia fallaría
	const options = {} as never

	it('reuses a quoted sticker and quoted audio without downloading or uploading', async () => {
		const payload = await prepareAudioStickerMessage(
			{
				quoted: { message: { stickerMessage: { ...stickerMessage } } },
				audio: { message: { audioMessage: { ...audioMessage } } }
			},
			options
		)
		const sticker = payload.audioStickerMessage.message.stickerMessage

		expect(sticker.directPath).toBe(stickerMessage.directPath)
		expect(sticker.mediaKey).toEqual(stickerMessage.mediaKey)
		expect(sticker.stickerSentTs).toEqual(expect.any(Number))
		expect(sticker.audioMessage?.directPath).toBe(audioMessage.directPath)
		expect(sticker.audioMessage?.ptt).toBe(false)
		expect(sticker.audioMessage?.viewOnce).toBe(false)
	})

	it('reuses both media from a quoted audio sticker', async () => {
		const payload = await prepareAudioStickerMessage(
			{
				quoted: {
					message: {
						audioStickerMessage: {
							message: { stickerMessage: { ...stickerMessage, audioMessage: { ...audioMessage } } }
						}
					}
				}
			},
			options
		)
		const sticker = payload.audioStickerMessage.message.stickerMessage

		expect(sticker.directPath).toBe(stickerMessage.directPath)
		expect(sticker.audioMessage?.directPath).toBe(audioMessage.directPath)
	})

	it('reuses direct sticker/audio message objects with a mediaKey', async () => {
		const payload = await prepareAudioStickerMessage(
			{ sticker: { ...stickerMessage }, audio: { ...audioMessage } } as never,
			options
		)

		expect(payload.audioStickerMessage.message.stickerMessage.audioMessage?.mediaKey).toEqual(audioMessage.mediaKey)
	})

	it('throws when there is no audio source at all', async () => {
		await expect(
			prepareAudioStickerMessage({ quoted: { message: { stickerMessage: { ...stickerMessage } } } }, options)
		).rejects.toThrow('needs { audio }')
	})
})

describe('video to animated WebP encoding', () => {
	it('trims to the WhatsApp animated sticker limits instead of encoding the whole video', () => {
		// regresión 2026-12-13: un video de 62 s sin recorte ni tope de
		// tamaño generaba un WebP de varios MB que WhatsApp mostraba estático
		expect(ANIMATED_STICKER_MAX_SECONDS).toBe(10)
		expect(ANIMATED_STICKER_MAX_BYTES).toBe(500_000)
		for (const profile of videoToWebpProfiles) {
			const options = buildVideoToWebpOptions(profile)
			expect(options.slice(0, 2)).toEqual(['-t', '10'])
			expect(options.join(' ')).toContain(`fps=${profile.fps}`)
			expect(options.join(' ')).toContain(`scale=${profile.size}:${profile.size}`)
			expect(options).toContain('libwebp_anim')
			expect(options.slice(options.indexOf('-loop'), options.indexOf('-loop') + 2)).toEqual(['-loop', '0'])
		}

		// perfiles descendentes: cada intento pesa menos que el anterior
		const weights = videoToWebpProfiles.map(({ fps, quality, size }) => fps * quality * size * size)
		expect(weights).toEqual([...weights].sort((a, b) => b - a))
	})

	it('produces an animated sticker within the size limit from a long video', async () => {
		// integración real solo donde haya ffmpeg + fluent-ffmpeg (peer opcional)
		const available = await execFileAsync('ffmpeg', ['-version'])
			.then(async () => {
				const specifier = 'fluent-ffmpeg'
				await import(specifier)
				return true
			})
			.catch(() => false)
		if (!available) {
			return
		}

		const directory = await mkdtemp(join(tmpdir(), 'baileys-audio-sticker-test-'))
		try {
			const videoPath = join(directory, 'long.mp4')
			await execFileAsync('ffmpeg', [
				'-y',
				'-loglevel',
				'error',
				'-f',
				'lavfi',
				'-i',
				'testsrc2=size=640x360:rate=30:duration=12',
				'-f',
				'lavfi',
				'-i',
				'sine=frequency=440:duration=12',
				'-c:v',
				'libx264',
				'-pix_fmt',
				'yuv420p',
				'-c:a',
				'aac',
				'-shortest',
				videoPath
			])
			const video = await readFile(videoPath)
			const payload = await prepareAudioStickerMessage({ video }, {
				upload: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/v/test', directPath: '/v/test' })
			} as never)
			const sticker = payload.audioStickerMessage.message.stickerMessage
			expect(sticker.isAnimated).toBe(true)
			expect(Number(sticker.fileLength)).toBeLessThanOrEqual(ANIMATED_STICKER_MAX_BYTES)
			expect(sticker.width).toBe(sticker.height)
			expect(Number(sticker.width)).toBeLessThanOrEqual(512)
			// el audio derivado también se recorta a 10 s
			expect(Number(sticker.audioMessage?.seconds ?? 0)).toBeLessThanOrEqual(ANIMATED_STICKER_MAX_SECONDS + 1)
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	}, 120_000)
})
