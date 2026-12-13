import { proto } from '../../../WAProto/index.js'
import { buildAudioStickerMessage, prepareAudioStickerMessage } from '../../Utils/audio-sticker'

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
