import { getChatThemeExamples, normalizeChatThemeWallpaper, prepareChatThemeMessages } from '../../Utils/chat-theme'

describe('chat theme stock wallpapers', () => {
	it('resolves the 2027 stock wallpaper IDs and their aliases', async () => {
		for (const [input, stockImageId] of [
			['wallpaper_happy_new_year_2027', 'wallpaper_happy_new_year_2027_001'],
			['wallpaper_happy_new_year_2027_001', 'wallpaper_happy_new_year_2027_001'],
			['wallpaper_midnight_2027', 'wallpaper_midnight_2027_001'],
			['wallpaper_midnight_2027_001', 'wallpaper_midnight_2027_001']
		]) {
			const [message] = await prepareChatThemeMessages({ stockWallpaper: input })
			expect(message?.protocolMessage?.chatThemeSetting?.stockImage?.stockImageId).toBe(stockImageId)
		}
	})

	it('lists the 2027 stock wallpapers in the examples', () => {
		const { themes } = getChatThemeExamples()
		expect(themes.wallpaper_happy_new_year_2027).toBe('wallpaper_happy_new_year_2027_001')
		expect(themes.wallpaper_midnight_2027).toBe('wallpaper_midnight_2027_001')
	})
})

describe('normalizeChatThemeWallpaper', () => {
	it('trims pasted links and lowercases the scheme', () => {
		expect(normalizeChatThemeWallpaper('  HTTPS://example.com/wallpaper.jpg  ')).toEqual({
			url: 'https://example.com/wallpaper.jpg'
		})
		expect(normalizeChatThemeWallpaper('\nHttp://example.com/wallpaper.jpg\t')).toEqual({
			url: 'http://example.com/wallpaper.jpg'
		})
	})

	it('normalizes { url } objects and URL instances', () => {
		expect(normalizeChatThemeWallpaper({ url: '  HTTPS://example.com/a.jpg ' })).toEqual({
			url: 'https://example.com/a.jpg'
		})
		expect(normalizeChatThemeWallpaper(new URL('https://example.com/a.jpg'))).toEqual({
			url: 'https://example.com/a.jpg'
		})
	})

	it('leaves local paths and buffers alone apart from trimming', () => {
		expect(normalizeChatThemeWallpaper('  ./wallpaper.jpg ')).toEqual({ url: './wallpaper.jpg' })
		const buffer = Buffer.from('img')
		expect(normalizeChatThemeWallpaper(buffer)).toBe(buffer)
		expect(normalizeChatThemeWallpaper(new Uint8Array([1, 2]))).toEqual(Buffer.from([1, 2]))
	})
})
