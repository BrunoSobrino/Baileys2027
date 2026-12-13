/**
 * src/Utils/chat-theme.ts
 *
 * Port de Elaina (src/Utils/chat-theme.js, MIT). LEÍDO COMPLETO (466 líneas)
 * antes de portar: limpio — sin red propia, sin eval, sin shell con input del
 * usuario. Escribe temporales en `os.tmpdir()` (`elaina-chat-wallpaper-*`) y
 * los borra; el fondo se sube con la función `upload` que da el bot.
 * `prepareChatThemeMessages` construye `ChatThemeSetting`: color/burbuja por
 * preset o hex, fondo (stock, imagen propia, video/GIF a thumb, animado) y reset.
 *
 * NOTAS DE INTEGRACIÓN (leer antes de fusionar):
 * 1. PROTO: tras el proto sync (PR #9), el WAProto de Baileys2027 SÍ tiene
 *    `Message.ChatThemeSetting` y `ProtocolMessage.Type.CHAT_THEME_SETTING`
 *    (valor 34). `prepareChatThemeMessages` ya no lanza el error de proto
 *    ausente; el resto (presets, parseo de color, resolución de esquemas)
 *    funciona tal cual.
 * 2. HKDF: `encryptedStream` en Baileys2027 no acepta el 4º parámetro
 *    `hkdfInfo` de Elaina; la info sale de `MEDIA_HKDF_KEY_MAPPING`. Hay que
 *    añadir `'chat-wallpaper': 'Chat Wallpaper'` a ese mapa en
 *    `src/Defaults/index.ts` o la clave derivada sale mal
 *    (`WhatsApp undefined Keys`).
 * 3. THUMB: `extractVideoThumb` de Baileys2027 es interno, con otra firma
 *    (escribe a archivo, devuelve void). El thumb de video/GIF se hace aquí
 *    con un helper local por fluent-ffmpeg (peer opcional, import dinámico),
 *    igual que en audio-sticker.ts.
 */

import { Boom } from '@hapi/boom'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough } from 'stream'
import { proto } from '../../WAProto/index.js'
import type { MediaType } from '../Defaults/index.js'
import type { MessageContentGenerationOptions, WAMediaUpload } from '../Types'
import { encryptedStream, getStream, toBuffer } from './messages-media.js'

/** Valor de `ProtocolMessage.Type.CHAT_THEME_SETTING` en el proto (34, presente en Baileys2027 tras el proto sync). */
export const CHAT_THEME_SETTING_TYPE = 34 as proto.Message.ProtocolMessage.Type

const requireChatThemeSetting = () => {
	const type = (proto.Message as unknown as Record<string, unknown>).ChatThemeSetting as
		| { fromObject: (obj: Record<string, unknown>) => proto.Message }
		| undefined
	if (!type?.fromObject) {
		throw new TypeError(
			'chat themes need WAProto with Message.ChatThemeSetting (sync the proto from a newer WhatsApp Web snapshot first)'
		)
	}

	return type
}

/** Extrae el primer frame de un video/GIF a JPEG en memoria (fluent-ffmpeg, peer opcional). */
const extractVideoThumbToBuffer = async (sourcePath: string): Promise<Buffer> => {
	let ffmpeg: any
	try {
		const specifier = 'fluent-ffmpeg'
		const mod = await import(specifier)
		ffmpeg = mod.default ?? mod
	} catch {
		throw new Boom('chat wallpaper video conversion needs fluent-ffmpeg installed (optional peer dependency)', {
			statusCode: 400
		})
	}

	const output = new PassThrough()
	const chunks: Buffer[] = []
	output.on('data', chunk => chunks.push(chunk as Buffer))
	await new Promise<void>((resolve, reject) => {
		output.on('end', resolve)
		output.on('error', reject)
		ffmpeg(sourcePath)
			.outputOptions([
				'-ss',
				'00:00:00',
				'-vf',
				'scale=1080:1080:force_original_aspect_ratio=decrease',
				'-vframes',
				'1',
				'-f',
				'image2'
			])
			.on('error', reject)
			.pipe(output, { end: true })
	})
	return Buffer.concat(chunks)
}

export const CHAT_THEME_COLOR_PRESETS = Object.freeze({
	pink: '#ff69b4',
	biru: '#1e90ff',
	ungu: '#9b59b6',
	hitam: '#121212',
	hijau: '#2ecc71',
	merah: '#e74c3c',
	kuning: '#f1c40f',
	oren: '#e67e22',
	putih: '#f5f6fa'
})

const THEME_FAMILIES: Record<string, string> = {
	default: 'Default',
	'whatsapp-green': 'WhatsApp-Green',
	'pearl-indigo': 'Pearl-Indigo',
	'tyrian-purple': 'Tyrian-Purple',
	'sunset-orange': 'Sunset-Orange',
	'merino-teal': 'Merino-Teal',
	'royal-blue': 'Royal-Blue',
	'dark-cerulean': 'Dark-Cerulean',
	'charcoal-green': 'Charcoal-Green',
	'persian-plum': 'Persian-Plum',
	'dune-mono': 'Dune-Mono',
	'default-blue': 'Default-Blue',
	'default-mono': 'Default-Mono',
	'sky-blue': 'Sky-Blue',
	brown: 'Brown',
	cream: 'Cream',
	emerald: 'Emerald',
	lemon: 'Lemon',
	lime: 'Lime',
	pink: 'Pink',
	red: 'Red',
	'sunrise-orange': 'Sunrise-Orange',
	'warm-yellow': 'Warm-Yellow'
}

const MINIMAL_THEMES = new Set(['default-blue', 'default-mono', 'sky-blue', 'pearl-indigo'])
const schemes: Record<string, string> = { ...THEME_FAMILIES }
for (const [alias, id] of Object.entries(THEME_FAMILIES)) {
	if (alias !== 'default') {
		schemes[`${alias}-tonal`] = `${id}@Tonal`
	}

	if (MINIMAL_THEMES.has(alias)) {
		schemes[`${alias}-minimal`] = `${id}@Minimal`
	}
}

export const CHAT_THEME_PRESETS = Object.freeze(schemes)
export const CHAT_BUBBLE_PRESETS = CHAT_THEME_PRESETS
export const CHAT_ANIMATED_WALLPAPER_PRESETS = Object.freeze({
	gradient: 'gradient',
	iridescent: 'iridescent',
	aurora: 'aurora',
	'lava-lamp': 'lavaLamp'
})
const CHAT_STOCK_WALLPAPER_IDS = Object.freeze([
	'wallpaper_copper_blue_001',
	'wallpaper_neon_dusk_001',
	'wallpaper_fresh_rose_001',
	'wallpaper_orange_001',
	'wallpaper_morning_001',
	'wallpaper_peach_001',
	'wallpaper_bloom_001',
	'wallpaper_dusk_001',
	'wallpaper_laser_001',
	'wallpaper_violet_001',
	'wallpaper_leak_001',
	'wallpaper_lilac_001',
	'wallpaper_night_001',
	'wallpaper_space_001',
	'wallpaper_sunset_001',
	'wallpaper_blue_gray_001',
	'wallpaper_muk_001',
	'wallpaper_late_night_001',
	'wallpaper_agave_cactus_orange_stucco_wall_001',
	'wallpaper_joshua_tree_moon_001',
	'wallpaper_airplane_palm_tree_001',
	'wallpaper_black_sand_beach_hawaii_001',
	'wallpaper_looking_up_palm_trees_001',
	'wallpaper_beach_top_view_bileffahi_001',
	'wallpaper_fall_grand_teton_mountains_wyoming_001',
	'wallpaper_buttes_in_monument_valley_arizona_001',
	'wallpaper_beach_palm_trees_001',
	'wallpaper_sunset_icebergs_greenland_001',
	'wallpaper_kauai_shore_hawaii_001',
	'wallpaper_migrating_bird_sun_001',
	'wallpaper_sunrise_yosemite_national_park_001',
	'wallpaper_winding_road_utah_001',
	'wallpaper_green_meadow_on_hill_001',
	'wallpaper_rock_joshua_tree_national_park_001',
	'wallpaper_icebergs_floating_over_sea_greenland_001',
	'wallpaper_vermilion_cliffs_national_monument_001',
	'wallpaper_moon_maple_tree_001',
	'wallpaper_mesa_arch_utah_001',
	'wallpaper_sunset_snowy_mountain_ridge_alaska_001',
	'wallpaper_daytime_snow_covered_desert_001',
	'wallpaper-00012',
	'wallpaper-00028',
	'wallpaper-00029',
	'wallpaper-00030',
	'wallpaper-00027',
	'wallpaper-00008',
	'wallpaper-00021',
	'wallpaper-00019',
	'wallpaper-00011',
	'wallpaper-00022',
	'wallpaper-00018',
	'wallpaper-00001',
	'wallpaper-00025',
	'wallpaper_burger_hotdog_floaties_001',
	'wallpaper_dark_iridescent_liquid_001',
	'wallpaper_prism_cake_001',
	'wallpaper-00006',
	'wallpaper_heart_necklace_001',
	'wallpaper_chrome_metal_001',
	'wallpaper-00002',
	'wallpaper_rhinestone_stickers_001',
	'wallpaper-00010',
	'wallpaper-00003',
	'wallpaper-00009',
	'wallpaper_soft_lemon_001',
	'wallpaper_star_shape_balloons_001',
	'wallpaper-00016',
	'wallpaper_glossy_heart_001',
	'wallpaper-00020',
	'wallpaper_glossy_star_001',
	'wallpaper_heart_and_bubble_001',
	'wallpaper-00013',
	'wallpaper-00023',
	'wallpaper_soft_grape_001',
	'wallpaper_clear_resin_sculpture_001',
	'wallpaper_chrome_cherry_001',
	'wallpaper_disco_tomato_001',
	'wallpaper_charcoal_heart_001',
	'wallpaper_clear_organic_resin_in_dark_001',
	'wallpaper_hexagon_mercedes_001',
	'wallpaper_blue_stars_karol_g_001',
	'wallpaper_pink_ribbons_loveshackfancy_001',
	'wallpaper_lion_HP_001',
	'wallpaper_badger_HP_001',
	'wallpaper_bird_HP_001',
	'wallpaper_snake_HP_001',
	'wallpaper_happy_new_year_2027_001',
	'wallpaper_midnight_2027_001'
])
const CHAT_SCHEME_IDS = new Set(Object.values(CHAT_THEME_PRESETS))
const CHAT_ANIMATED_WALLPAPER_IDS = new Set<string>(Object.values(CHAT_ANIMATED_WALLPAPER_PRESETS))
const CHAT_STOCK_WALLPAPER_ID_SET = new Set(CHAT_STOCK_WALLPAPER_IDS)
const CHAT_STOCK_WALLPAPER_PRESETS = Object.freeze(
	Object.fromEntries(CHAT_STOCK_WALLPAPER_IDS.map(id => [id.endsWith('_001') ? id.slice(0, -4) : id, id]))
)

const RESET_WORDS = new Set(['reset', 'clear', 'hapus', 'default'])
const EXAMPLE_WORDS = new Set(['example', 'examples', 'contoh', 'list'])
const ARGB_ALPHA = 0xff000000

export const isChatThemeExample = (content: unknown): boolean =>
	typeof content === 'string' && EXAMPLE_WORDS.has(content.trim().toLowerCase())

export const getChatThemeExamples = () => ({
	themes: {
		...CHAT_THEME_PRESETS,
		...CHAT_STOCK_WALLPAPER_PRESETS
	},
	bubbles: CHAT_BUBBLE_PRESETS,
	animatedWallpapers: CHAT_ANIMATED_WALLPAPER_PRESETS,
	usage: [
		"conn.setThemeGroup(m.chat, { theme: 'pink' })",
		"conn.setThemeGroup(m.chat, { bubble: 'royal-blue' })",
		"conn.setThemeGroup(m.chat, { theme: 'pink', bubble: 'royal-blue' })",
		"conn.setThemeGroup(m.chat, { theme: './wallpaper.jpg', bubble: 'pink-tonal' })",
		"conn.setThemeGroup(m.chat, { theme: 'wallpaper_bloom', dimLevel: 0.2 })",
		"conn.setThemeGroup(m.chat, { animatedWallpaper: 'aurora', dimLevel: 0.2 })",
		'conn.setThemeGroup(m.chat, { reset: true })'
	]
})

const parseColor = (value: unknown): number => {
	if (typeof value !== 'string') {
		throw new Boom('chat theme color must be a hex string', { statusCode: 400 })
	}

	const input = value.trim().toLowerCase()
	const resolved = (CHAT_THEME_COLOR_PRESETS as Record<string, string>)[input] || input
	const hex = resolved.startsWith('#') ? resolved.slice(1) : resolved
	if (!/^[0-9a-f]{6}$/.test(hex)) {
		throw new Boom('chat theme color must be #RRGGBB or a known preset', { statusCode: 400 })
	}

	return (ARGB_ALPHA | parseInt(hex, 16)) >>> 0
}

const findScheme = (value: string): string | null => {
	const input = value.trim()
	if (CHAT_SCHEME_IDS.has(input)) {
		return input
	}

	const alias = input.toLowerCase().replace(/[\s_@]+/g, '-')
	return CHAT_THEME_PRESETS[alias] || null
}

const resolveScheme = (value: unknown, label: string): string => {
	if (typeof value !== 'string' || !value.trim()) {
		throw new Boom(`${label} must be a theme ID from setThemeGroup(jid, 'example')`, { statusCode: 400 })
	}

	const scheme = findScheme(value)
	if (!scheme) {
		throw new Boom(`${label} is unknown; use setThemeGroup(jid, 'example')`, { statusCode: 400 })
	}

	return scheme
}

const findAnimatedWallpaper = (value: unknown): string | null => {
	if (typeof value !== 'string') {
		return null
	}

	const input = value.trim()
	if (CHAT_ANIMATED_WALLPAPER_IDS.has(input)) {
		return input
	}

	const alias = input.toLowerCase().replace(/[\s_@]+/g, '-')
	return (CHAT_ANIMATED_WALLPAPER_PRESETS as Record<string, string>)[alias] || null
}

const resolveAnimatedWallpaper = (value: unknown): string => {
	const id = findAnimatedWallpaper(value)
	if (!id) {
		throw new Boom('animatedWallpaper must be gradient, iridescent, aurora, or lava-lamp', { statusCode: 400 })
	}

	return id
}

const findStockWallpaper = (value: unknown): string | null => {
	if (typeof value !== 'string') {
		return null
	}

	const input = value.trim()
	if (CHAT_STOCK_WALLPAPER_ID_SET.has(input)) {
		return input
	}

	return (CHAT_STOCK_WALLPAPER_PRESETS as Record<string, string>)[input] || null
}

const resolveStockWallpaper = (value: unknown): string => {
	const id = findStockWallpaper(value)
	if (!id) {
		throw new Boom("stockWallpaper must be an ID from setThemeGroup(jid, 'example')", { statusCode: 400 })
	}

	return id
}

export type ChatThemeWallpaper = string | Buffer | Uint8Array | URL | { url: string | URL }

export type ChatThemeContent =
	| string
	| Buffer
	| Uint8Array
	| URL
	| {
			theme?: ChatThemeWallpaper
			bubble?: string
			colorSchemeId?: string
			color?: string
			wallpaper?: ChatThemeWallpaper
			stockWallpaper?: string
			animatedWallpaper?: string
			themeScheme?: string
			dimLevel?: number
			reset?: boolean
	  }

const normalizeContent = (content: ChatThemeContent | undefined | null): Record<string, any> => {
	if (content === null || content === undefined) {
		throw new Boom('setThemeGroup needs a theme, bubble, wallpaper, animatedWallpaper, color, or reset', {
			statusCode: 400
		})
	}

	if (typeof content === 'string') {
		const value = content.trim()
		if (RESET_WORDS.has(value.toLowerCase())) {
			return { reset: true }
		}

		if (findAnimatedWallpaper(value)) {
			return { animatedWallpaper: value }
		}

		if (findStockWallpaper(value)) {
			return { stockWallpaper: value }
		}

		if (
			value.startsWith('#') ||
			(CHAT_THEME_COLOR_PRESETS as Record<string, string>)[value.toLowerCase()] ||
			/^[0-9a-f]{6}$/i.test(value)
		) {
			return { color: value }
		}

		return { wallpaper: value }
	}

	if (Buffer.isBuffer(content) || content instanceof Uint8Array || content instanceof URL) {
		return { wallpaper: content }
	}

	if (typeof content !== 'object') {
		throw new Boom('setThemeGroup content is invalid', { statusCode: 400 })
	}

	return { ...content }
}

/**
 * Normaliza el fondo a `WAMediaUpload`: los enlaces se recortan (espacios al
 * pegar) y el esquema http(s) se baja a minúsculas, porque la detección de
 * URL de `getStream` es sensible a mayúsculas y un `HTTPS://…` caería como
 * ruta de archivo local.
 */
export const normalizeChatThemeWallpaper = (wallpaper: ChatThemeWallpaper): WAMediaUpload => {
	if (typeof wallpaper === 'string') {
		const url = wallpaper.trim().replace(/^https?:\/\//i, scheme => scheme.toLowerCase())
		return { url }
	}

	if (wallpaper instanceof URL) {
		return { url: wallpaper.toString() }
	}

	if (!Buffer.isBuffer(wallpaper) && !(wallpaper instanceof Uint8Array) && typeof wallpaper.url !== 'undefined') {
		const { url } = normalizeChatThemeWallpaper(wallpaper.url) as { url: string }
		return { ...wallpaper, url }
	}

	if (!Buffer.isBuffer(wallpaper) && wallpaper instanceof Uint8Array) {
		return Buffer.from(wallpaper)
	}

	return wallpaper as WAMediaUpload
}

const isGif = (buffer: Buffer): boolean =>
	buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6))
const isVideo = (buffer: Buffer): boolean =>
	buffer.length >= 12 &&
	(buffer.toString('ascii', 4, 8) === 'ftyp' ||
		(buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) ||
		(buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'AVI '))

export type ChatThemeOptions = Omit<MessageContentGenerationOptions, 'upload'> & {
	upload?: (
		encFilePath: string,
		params: { fileEncSha256B64: string; mediaType: string; timeoutMs?: number }
	) => Promise<{ directPath?: string }>
}

const prepareWallpaper = async (wallpaper: ChatThemeWallpaper, options: ChatThemeOptions): Promise<Buffer> => {
	const { stream } = await getStream(normalizeChatThemeWallpaper(wallpaper), options.options)
	const source = await toBuffer(stream)
	if (!source.length) {
		throw new Boom('chat wallpaper is empty', { statusCode: 400 })
	}

	if (!isGif(source) && !isVideo(source)) {
		return source
	}

	const directory = await fs.mkdtemp(join(tmpdir(), 'elaina-chat-wallpaper-'))
	try {
		const sourcePath = join(directory, 'source')
		await fs.writeFile(sourcePath, source)
		const converted = await extractVideoThumbToBuffer(sourcePath)
		if (!converted.length) {
			throw new Boom('ffmpeg produced an empty wallpaper frame', { statusCode: 400 })
		}

		return converted
	} catch (error) {
		throw new Boom(`failed to convert GIF/video wallpaper to JPEG: ${(error as Error).message}`, { statusCode: 400 })
	} finally {
		await fs.rm(directory, { recursive: true, force: true })
	}
}

const uploadWallpaper = async (wallpaper: ChatThemeWallpaper, options: ChatThemeOptions) => {
	if (typeof options.upload !== 'function') {
		throw new Boom('setThemeGroup wallpaper needs an uploaded media backend', { statusCode: 500 })
	}

	const media = await prepareWallpaper(wallpaper, options)
	// `encryptedStream` en Baileys2027 no acepta el 4º parámetro `hkdfInfo` de
	// Elaina ('Chat Wallpaper'): la info sale de MEDIA_HKDF_KEY_MAPPING, que
	// debe ganar la entrada 'chat-wallpaper' (ver cabecera).
	const encrypted = await encryptedStream(media, 'chat-wallpaper' as MediaType, {
		logger: options.logger,
		opts: options.options
	})
	try {
		const { directPath } = await options.upload(encrypted.encFilePath, {
			fileEncSha256B64: encrypted.fileEncSha256.toString('base64'),
			mediaType: 'chat-wallpaper',
			timeoutMs: options.mediaUploadTimeoutMs
		})
		if (!directPath) {
			throw new Boom('chat wallpaper upload returned no direct path', { statusCode: 500 })
		}

		return {
			directPath,
			mediaKey: encrypted.mediaKey,
			fileEncSha256: encrypted.fileEncSha256,
			fileSha256: encrypted.fileSha256
		}
	} finally {
		await fs.unlink(encrypted.encFilePath).catch(() => {})
	}
}

const buildMessage = ({
	bubble,
	color,
	wallpaper,
	stockImage,
	animatedWallpaper,
	reset,
	defaultWallpaper
}: {
	bubble?: string
	color?: number
	wallpaper?: Record<string, unknown>
	stockImage?: Record<string, unknown>
	animatedWallpaper?: Record<string, unknown>
	reset?: boolean
	defaultWallpaper?: boolean
}): proto.Message => {
	const ChatThemeSetting = requireChatThemeSetting()
	const chatThemeSetting = ChatThemeSetting.fromObject({
		settingTimestampMs: Date.now(),
		...(reset ? { clearTheme: true } : {}),
		...(bubble ? { colorSchemeId: bubble } : {}),
		...(defaultWallpaper ? { defaultWallpaper: {} } : {}),
		...(color !== null && color !== undefined
			? { solidColor: { backgroundLightArgb: color, backgroundDarkArgb: color } }
			: {}),
		...(stockImage ? { stockImage } : {}),
		...(wallpaper ? { customImage: wallpaper } : {}),
		...(animatedWallpaper ? { animatedWallpaper } : {})
	})
	return proto.Message.fromObject({
		protocolMessage: {
			type: CHAT_THEME_SETTING_TYPE,
			chatThemeSetting
		}
	})
}

export const prepareChatThemeMessages = async (
	content: ChatThemeContent,
	options: ChatThemeOptions = {}
): Promise<proto.Message[]> => {
	requireChatThemeSetting()
	const input: Record<string, any> = normalizeContent(content)
	if (input.theme !== null && input.theme !== undefined) {
		if (
			(input.color !== null && input.color !== undefined) ||
			(input.wallpaper !== null && input.wallpaper !== undefined) ||
			(input.animatedWallpaper !== null && input.animatedWallpaper !== undefined) ||
			input.reset === true
		) {
			throw new Boom('theme cannot be combined with color, wallpaper, animatedWallpaper, or reset', { statusCode: 400 })
		}

		if (typeof input.theme === 'string') {
			const value = input.theme.trim()
			if (!value) {
				throw new Boom('theme must not be empty', { statusCode: 400 })
			}

			const scheme = findScheme(value)
			if (scheme) {
				input.themeScheme = scheme
			} else if (findAnimatedWallpaper(value)) {
				input.animatedWallpaper = value
			} else if (findStockWallpaper(value)) {
				input.stockWallpaper = value
			} else if (
				value.startsWith('#') ||
				(CHAT_THEME_COLOR_PRESETS as Record<string, string>)[value.toLowerCase()] ||
				/^[0-9a-f]{6}$/i.test(value)
			) {
				input.color = value
			} else {
				input.wallpaper = value
			}
		} else {
			input.wallpaper = input.theme
		}
	}

	if (
		input.bubble !== null &&
		input.bubble !== undefined &&
		input.colorSchemeId !== null &&
		input.colorSchemeId !== undefined
	) {
		throw new Boom('use only one of bubble or colorSchemeId', { statusCode: 400 })
	}

	const bubble =
		input.bubble !== null && input.bubble !== undefined ? resolveScheme(input.bubble, 'bubble') : input.colorSchemeId
	if (bubble !== null && bubble !== undefined && (typeof bubble !== 'string' || !bubble.trim())) {
		throw new Boom('chatThemeSetting.colorSchemeId must be a non-empty string', { statusCode: 400 })
	}

	const reset = input.reset === true
	const sources = [
		reset,
		input.color !== null && input.color !== undefined,
		input.wallpaper !== null && input.wallpaper !== undefined,
		input.stockWallpaper !== null && input.stockWallpaper !== undefined,
		input.animatedWallpaper !== null && input.animatedWallpaper !== undefined,
		input.themeScheme !== null && input.themeScheme !== undefined
	].filter(Boolean).length
	if (
		sources > 1 ||
		(sources === 0 && (bubble === null || bubble === undefined)) ||
		(reset && bubble !== null && bubble !== undefined)
	) {
		throw new Boom('setThemeGroup needs exactly one theme source, optionally one bubble, or reset', { statusCode: 400 })
	}

	if (reset) {
		return [buildMessage({ reset })]
	}

	const color = input.color !== null && input.color !== undefined ? parseColor(input.color) : undefined
	let wallpaper: Record<string, unknown> | undefined
	if (input.wallpaper !== null && input.wallpaper !== undefined) {
		wallpaper = await uploadWallpaper(input.wallpaper, options)
		if (input.dimLevel !== null && input.dimLevel !== undefined) {
			wallpaper.dimLevel = Number(input.dimLevel)
		}
	}

	let stockImage: Record<string, unknown> | undefined
	if (input.stockWallpaper !== null && input.stockWallpaper !== undefined) {
		stockImage = { stockImageId: resolveStockWallpaper(input.stockWallpaper) }
		if (input.dimLevel !== null && input.dimLevel !== undefined) {
			stockImage.dimLevel = Number(input.dimLevel)
		}
	}

	let animatedWallpaper: Record<string, unknown> | undefined
	if (input.animatedWallpaper !== null && input.animatedWallpaper !== undefined) {
		animatedWallpaper = { animatedWallpaperId: resolveAnimatedWallpaper(input.animatedWallpaper) }
		if (input.dimLevel !== null && input.dimLevel !== undefined) {
			animatedWallpaper.dimLevel = Number(input.dimLevel)
		}
	}

	if (input.themeScheme) {
		const themeMessage = buildMessage({ bubble: input.themeScheme, defaultWallpaper: true })
		if (bubble && bubble !== input.themeScheme) {
			return [themeMessage, buildMessage({ bubble })]
		}

		return [themeMessage]
	}

	return [buildMessage({ bubble, color, wallpaper, stockImage, animatedWallpaper })]
}

export const prepareChatThemeMessage = async (
	content: ChatThemeContent,
	options: ChatThemeOptions = {}
): Promise<proto.Message> => {
	const messages = await prepareChatThemeMessages(content, options)
	if (messages.length !== 1) {
		throw new Boom('named theme and bubble overrides require prepareChatThemeMessages', { statusCode: 400 })
	}

	return messages[0]!
}
