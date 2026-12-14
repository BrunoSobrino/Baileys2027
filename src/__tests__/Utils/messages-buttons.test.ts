import type { MessageContentGenerationOptions } from '../../Types'
import { generateWAMessageContent } from '../../Utils/messages'

const baseOptions: MessageContentGenerationOptions = {
	upload: async () => {
		throw new Error('upload should not be called for a buttons message')
	}
}

describe('generateWAMessageContent with buttons', () => {
	it('builds an interactiveMessage with a nativeFlowMessage for quick-reply buttons', async () => {
		const content = await generateWAMessageContent(
			{
				text: 'Pilih kategori:',
				footer: 'Mahiru Store',
				buttons: [
					{ id: 'store:layanan:media', displayText: 'Media' },
					{ id: 'store:layanan:apk', displayText: 'APK' }
				]
			},
			baseOptions
		)

		const interactive = content.interactiveMessage
		expect(interactive).toBeDefined()
		expect(interactive?.body?.text).toBe('Pilih kategori:')
		expect(interactive?.footer?.text).toBe('Mahiru Store')

		const flow = interactive?.nativeFlowMessage
		expect(flow?.messageVersion).toBe(1)
		expect(flow?.buttons).toHaveLength(2)
		expect(flow?.buttons?.[0]?.name).toBe('quick_reply')
		expect(JSON.parse(flow?.buttons?.[0]?.buttonParamsJson || '{}')).toEqual({
			display_text: 'Media',
			id: 'store:layanan:media'
		})
		expect(JSON.parse(flow?.buttons?.[1]?.buttonParamsJson || '{}')).toEqual({
			display_text: 'APK',
			id: 'store:layanan:apk'
		})
	})

	it('omits the footer when none is given', async () => {
		const content = await generateWAMessageContent(
			{
				text: 'Sudah bayar?',
				buttons: [{ id: 'done:1', displayText: 'Selesai' }]
			},
			baseOptions
		)

		expect(content.interactiveMessage?.body?.text).toBe('Sudah bayar?')
		expect(content.interactiveMessage?.footer).toBeNull()
		expect(content.interactiveMessage?.nativeFlowMessage?.buttons).toHaveLength(1)
	})

	it('rejects an empty buttons array', async () => {
		await expect(generateWAMessageContent({ text: 'Pilih:', buttons: [] }, baseOptions)).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
	})

	it('rejects more than 3 buttons', async () => {
		await expect(
			generateWAMessageContent(
				{
					text: 'Pilih:',
					buttons: [
						{ id: 'b1', displayText: 'Satu' },
						{ id: 'b2', displayText: 'Dua' },
						{ id: 'b3', displayText: 'Tiga' },
						{ id: 'b4', displayText: 'Empat' }
					]
				},
				baseOptions
			)
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('still builds a plain text message without buttons', async () => {
		const content = await generateWAMessageContent({ text: 'halo' }, baseOptions)

		expect(content.extendedTextMessage?.text).toBe('halo')
		expect(content.interactiveMessage).toBeNull()
	})
})

describe('generateWAMessageContent with list', () => {
	const listMessage = {
		text: 'Pilih medsos:',
		footer: 'Mahiru Store',
		list: {
			title: 'Pilih medsos',
			buttonText: 'Pilih medsos',
			sections: [
				{
					title: 'Sosial Media',
					rows: [
						{ id: 'store:platform:tiktok', title: 'TikTok', description: '2.422 layanan' },
						{ id: 'store:platform:instagram', title: 'Instagram' }
					]
				}
			]
		}
	}

	it('builds an interactiveMessage with a single_select native-flow button', async () => {
		const content = await generateWAMessageContent(listMessage, baseOptions)

		const interactive = content.interactiveMessage
		expect(interactive).toBeDefined()
		expect(interactive?.body?.text).toBe('Pilih medsos:')
		expect(interactive?.footer?.text).toBe('Mahiru Store')

		const flow = interactive?.nativeFlowMessage
		expect(flow?.messageVersion).toBe(1)
		expect(flow?.buttons).toHaveLength(1)
		expect(flow?.buttons?.[0]?.name).toBe('single_select')
		expect(JSON.parse(flow?.buttons?.[0]?.buttonParamsJson || '{}')).toEqual({
			title: 'Pilih medsos',
			button_text: 'Pilih medsos',
			sections: [
				{
					title: 'Sosial Media',
					rows: [
						{ id: 'store:platform:tiktok', title: 'TikTok', description: '2.422 layanan' },
						{ id: 'store:platform:instagram', title: 'Instagram', description: '' }
					]
				}
			]
		})
	})

	it('rejects a list without sections', async () => {
		await expect(
			generateWAMessageContent(
				{ text: 'Pilih:', list: { title: 'Pilih', buttonText: 'Pilih', sections: [] } },
				baseOptions
			)
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('rejects a section without rows', async () => {
		await expect(
			generateWAMessageContent(
				{
					text: 'Pilih:',
					list: { title: 'Pilih', buttonText: 'Pilih', sections: [{ title: 'Kosong', rows: [] }] }
				},
				baseOptions
			)
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})
})

describe('generateWAMessageContent with interactive', () => {
	const uploadOptions: MessageContentGenerationOptions = {
		upload: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/v/test', directPath: '/v/test' })
	}
	// PNG mínimo de 1x1
	const png = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
		'base64'
	)

	it('builds an interactiveMessage with a raw Buffer image header and empty nativeFlow buttons', async () => {
		const content = await generateWAMessageContent(
			{
				interactive: {
					header: { image: png },
					body: 'Halo dari elaina-baileys 1.5.0',
					footer: '@rexxhayanasidev/elaina-baileys',
					nativeFlow: { buttons: [] }
				}
			},
			uploadOptions
		)

		const interactive = content.interactiveMessage
		expect(interactive?.body?.text).toBe('Halo dari elaina-baileys 1.5.0')
		expect(interactive?.footer?.text).toBe('@rexxhayanasidev/elaina-baileys')
		expect(interactive?.header?.hasMediaAttachment).toBe(true)
		expect(interactive?.header?.imageMessage?.directPath).toBe('/v/test')
		expect(interactive?.nativeFlowMessage?.messageVersion).toBe(1)
		expect(interactive?.nativeFlowMessage?.buttons).toHaveLength(0)
	})

	it('accepts a stream image header and raw quick-reply buttons', async () => {
		const { Readable } = await import('stream')
		const content = await generateWAMessageContent(
			{
				interactive: {
					header: { title: 'Menu', image: { stream: Readable.from(png) } },
					body: { text: 'Pilih:' },
					nativeFlow: { buttons: [{ id: 'menu:1', displayText: 'Menu' }] }
				}
			},
			uploadOptions
		)

		expect(content.interactiveMessage?.header?.title).toBe('Menu')
		expect(content.interactiveMessage?.header?.imageMessage?.directPath).toBe('/v/test')
		expect(content.interactiveMessage?.nativeFlowMessage?.buttons?.[0]?.name).toBe('quick_reply')
	})

	it('builds an interactiveMessage without header media', async () => {
		const content = await generateWAMessageContent(
			{ interactive: { body: 'Halo', nativeFlow: { buttons: [] } } },
			baseOptions
		)

		expect(content.interactiveMessage?.body?.text).toBe('Halo')
		expect(content.interactiveMessage?.header).toBeNull()
	})
})

describe('interactive shorthand: offer, raw single_select, externalAdReply', () => {
	it('serializes offer shorthand into limited_time_offer with expiration in seconds', async () => {
		const content = await generateWAMessageContent(
			{
				interactive: {
					body: 'Panel',
					offer: { text: 'Dashboard', url: 'https://example.com', copyCode: 'MYSTIC', expirationTime: 1893456000000 },
					nativeFlow: { buttons: [] }
				}
			},
			baseOptions
		)
		const params = JSON.parse(content.interactiveMessage?.nativeFlowMessage?.messageParamsJson || '{}')
		expect(params.limited_time_offer).toEqual({
			text: 'Dashboard',
			url: 'https://example.com',
			copy_code: 'MYSTIC',
			expiration_time: 1893456000
		})
	})

	it('keeps existing messageParamsJson keys when offer shorthand is added', async () => {
		const content = await generateWAMessageContent(
			{
				interactive: {
					body: 'Panel',
					offer: { text: 'Dashboard', copy_code: 'MYSTIC', expiration_time: 1893456000 },
					nativeFlow: { buttons: [], messageParamsJson: JSON.stringify({ bottom_sheet: { list_title: 'Menu' } }) }
				}
			},
			baseOptions
		)
		const params = JSON.parse(content.interactiveMessage?.nativeFlowMessage?.messageParamsJson || '{}')
		expect(params.bottom_sheet).toEqual({ list_title: 'Menu' })
		expect(params.limited_time_offer.expiration_time).toBe(1893456000)
	})

	it('resolves a raw single_select button without manual buttonParamsJson', async () => {
		const content = await generateWAMessageContent(
			{
				interactive: {
					body: 'Panel',
					nativeFlow: {
						buttons: [
							{
								name: 'single_select',
								title: 'Abrir menú',
								sections: [{ title: 'Acciones', rows: [{ title: 'Ping', id: '.ping' }] }]
							}
						]
					}
				}
			},
			baseOptions
		)
		const button = content.interactiveMessage?.nativeFlowMessage?.buttons?.[0]
		expect(button?.name).toBe('single_select')
		expect(JSON.parse(button?.buttonParamsJson || '{}')).toEqual({
			title: 'Abrir menú',
			sections: [{ title: 'Acciones', rows: [{ title: 'Ping', description: '', id: '.ping' }] }]
		})
	})

	it('resolves implicit single_select from sections and named params buttons', async () => {
		const content = await generateWAMessageContent(
			{
				interactive: {
					body: 'Panel',
					buttons: [
						{
							title: 'Abrir menú',
							sections: [{ title: 'A', rows: [{ title: 'Ping', description: 'Latencia', id: '.ping' }] }]
						},
						{ name: 'cta_url', params: { display_text: 'Web', url: 'https://example.com' } }
					]
				}
			},
			baseOptions
		)
		const buttons = content.interactiveMessage?.nativeFlowMessage?.buttons
		expect(buttons?.[0]?.name).toBe('single_select')
		expect(buttons?.[1]?.name).toBe('cta_url')
		expect(JSON.parse(buttons?.[1]?.buttonParamsJson || '{}')).toEqual({
			display_text: 'Web',
			url: 'https://example.com'
		})
	})

	it('normalizes top-level externalAdReply into contextInfo', async () => {
		const thumbnail = Buffer.from([1, 2, 3])
		const content = await generateWAMessageContent(
			{
				text: 'Enlace https://example.com',
				linkPreview: null,
				externalAdReply: {
					title: 'TheMystic-Bot-MD',
					body: 'Bot de WhatsApp',
					thumbnail,
					renderLargerThumbnail: true,
					sourceUrl: 'https://example.com',
					showAdAttribution: false
				}
			},
			baseOptions
		)
		const reply = content.extendedTextMessage?.contextInfo?.externalAdReply
		expect(reply?.title).toBe('TheMystic-Bot-MD')
		expect(reply?.mediaType).toBe(1)
		expect(reply?.renderLargerThumbnail).toBe(true)
		// regresión: nunca derivar mediaUrl/thumbnailUrl de sourceUrl
		expect(reply?.mediaUrl).toBeUndefined()
		expect(reply?.thumbnailUrl).toBeUndefined()
		expect(Buffer.from(reply?.thumbnail as Uint8Array)).toEqual(thumbnail)
	})

	it('accepts jpegThumbnail alias and lets explicit contextInfo win', async () => {
		const content = await generateWAMessageContent(
			{
				text: 'Enlace',
				linkPreview: null,
				externalAdReply: { title: 'Atajo', jpegThumbnail: Buffer.from([9]) },
				contextInfo: { externalAdReply: { title: 'Explícito', mediaType: 1 } }
			},
			baseOptions
		)
		expect(content.extendedTextMessage?.contextInfo?.externalAdReply?.title).toBe('Explícito')
	})
})

describe('externalAdReply vs link preview (WhatsApp normal oculta la tarjeta)', () => {
	it('does not generate a competing link preview when externalAdReply is present', async () => {
		let urlInfoCalls = 0
		const content = await generateWAMessageContent(
			{
				text: 'Prueba https://github.com/BrunoSobrino/TheMystic-Bot-MD',
				externalAdReply: {
					title: 'TheMystic-Bot-MD',
					body: 'Bot de WhatsApp',
					thumbnail: Buffer.from([1, 2, 3]),
					renderLargerThumbnail: true,
					sourceUrl: 'https://github.com/BrunoSobrino/TheMystic-Bot-MD',
					showAdAttribution: false
				}
			},
			{
				...baseOptions,
				getUrlInfo: async () => {
					urlInfoCalls++
					return { 'canonical-url': 'https://github.com', 'matched-text': 'https://github.com', title: 'GitHub' }
				}
			}
		)
		expect(urlInfoCalls).toBe(0)
		expect(content.extendedTextMessage?.matchedText).toBeFalsy()
		const reply = content.extendedTextMessage?.contextInfo?.externalAdReply
		expect(reply?.title).toBe('TheMystic-Bot-MD')
		// regresión: mediaUrl NO se deriva de sourceUrl (HTML con mediaType
		// IMAGE hacía que WhatsApp normal descartara la tarjeta)
		expect(reply?.mediaUrl).toBeUndefined()
		expect(reply?.thumbnailUrl).toBeUndefined()
		expect(reply?.sourceUrl).toBe('https://github.com/BrunoSobrino/TheMystic-Bot-MD')
	})

	it('also suppresses the preview and does not derive mediaUrl for contextInfo form', async () => {
		let urlInfoCalls = 0
		const content = await generateWAMessageContent(
			{
				text: 'Prueba https://example.com',
				contextInfo: {
					externalAdReply: {
						title: 'Tarjeta',
						mediaType: 1,
						sourceUrl: 'https://example.com',
						renderLargerThumbnail: false
					}
				}
			},
			{
				...baseOptions,
				getUrlInfo: async () => {
					urlInfoCalls++
					return { 'canonical-url': 'https://example.com', 'matched-text': 'https://example.com', title: 'Example' }
				}
			}
		)
		expect(urlInfoCalls).toBe(0)
		expect(content.extendedTextMessage?.contextInfo?.externalAdReply?.mediaUrl).toBeUndefined()
		expect(content.extendedTextMessage?.contextInfo?.externalAdReply?.sourceUrl).toBe('https://example.com')
	})

	it('keeps mediaUrl only when the caller passes it explicitly', async () => {
		const content = await generateWAMessageContent(
			{
				text: 'Prueba',
				linkPreview: null,
				externalAdReply: {
					title: 'Tarjeta',
					mediaType: 1,
					sourceUrl: 'https://example.com/pagina',
					mediaUrl: 'https://example.com/imagen.jpg'
				}
			},
			baseOptions
		)
		expect(content.extendedTextMessage?.contextInfo?.externalAdReply?.mediaUrl).toBe('https://example.com/imagen.jpg')
	})
})
