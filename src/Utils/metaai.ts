/**
 * src/Utils/metaai.ts
 *
 * Constructores de secciones de contenido estilo Meta AI para AIRich
 * (mapas, deportes, vídeo, recordatorios, calendario, quizzes, comparativas,
 * upsell de cuota, etc.), más lectura, verificación y reenvío de respuestas
 * ricas firmadas (richResponseMessage).
 *
 * Port de `src/MessageBuilder/metaai.js` de Elaina Baileys (licencia MIT del
 * repo de origen; avisos conservados en LICENSE y NOTICE.md). Solo se portó
 * este archivo: nada de A2UI/Bloks (metaai.js no trae nada de eso).
 *
 * El watermark Nixel / marcador de firma placeholder vive en airich.ts
 * (AIRich.generateVerificationMetadata); este archivo no firma nada: solo
 * verifica firmas reales con bot-signature.ts y reenvía respuestas ya
 * firmadas tal cual llegaron.
 *
 * Notas de integración (mismo PR):
 * - `AIRich` vive en ./airich.ts (se porta en paralelo); aquí solo se usa
 *   su `AIRich.newLayout` y `AIRich.wrapRichResponse`, tal como hace el
 *   original. `AddonActionType` vive en ./airich-sections.ts y se usa para
 *   validar `addonActionSection`.
 * - `verifyBotSignature` y `BOT_SIGNATURE_USE_CASE_WA_BOT_MSG` viven en
 *   ./bot-signature.ts (se porta en paralelo).
 */

import type { MessageGenerationOptionsFromContent, WAMessage, WAMessageContent } from '../Types'
import { AIRich } from './airich.js'
import { AddonActionType } from './airich-sections.js'
import { BOT_SIGNATURE_USE_CASE_WA_BOT_MSG, verifyBotSignature } from './bot-signature.js'
import { generateWAMessageFromContent } from './messages.js'

// TODO: tipar con WASocket — el cliente/socket se tipa como `any` para que
// compile mientras se integra con el tipo WASocket del repo.
type SocketClient = any

/** Un layout AIRich: objeto con `__typename` y `view_model`. */
export type MetaAISection = Record<string, any>

/** Datos libres de un campo `typed()`: objeto con `__typename`. */
export type TypedObject = Record<string, any>

// ─── Enums ──────────────────────────────────────────────────────────────────

export const MapQueryStatus = Object.freeze({ FETCHING: 'FETCHING', FETCHED: 'FETCHED', FAILED: 'FAILED' } as const)
export type MapQueryStatusValue = (typeof MapQueryStatus)[keyof typeof MapQueryStatus]
export const MapItemMarkerType = Object.freeze({ PIN: 'PIN', RADIUS: 'RADIUS' } as const)
export type MapItemMarkerTypeValue = (typeof MapItemMarkerType)[keyof typeof MapItemMarkerType]
export const PlaceDetailsItemType = Object.freeze({
	PLACE: 'PLACE',
	MARKETPLACE_LISTING: 'MARKETPLACE_LISTING'
} as const)
export type PlaceDetailsItemTypeValue = (typeof PlaceDetailsItemType)[keyof typeof PlaceDetailsItemType]
export const PlaceOpeningStatus = Object.freeze({ OPEN: 'OPEN', CLOSED: 'CLOSED' } as const)
export type PlaceOpeningStatusValue = (typeof PlaceOpeningStatus)[keyof typeof PlaceOpeningStatus]
export const PlacePriceLevel = Object.freeze({
	CHEAP: 'CHEAP',
	MODERATE: 'MODERATE',
	EXPENSIVE: 'EXPENSIVE',
	SPLURGE: 'SPLURGE'
} as const)
export type PlacePriceLevelValue = (typeof PlacePriceLevel)[keyof typeof PlacePriceLevel]

export const ClippyArtifactType = Object.freeze({ MINI_APP: 'MINI_APP', STATIC_HTML: 'STATIC_HTML' } as const)
export type ClippyArtifactTypeValue = (typeof ClippyArtifactType)[keyof typeof ClippyArtifactType]

export const SportsLeague = Object.freeze({ NFL: 'NFL', EURO: 'EURO', WORLD_CUP: 'WORLD_CUP' } as const)
export type SportsLeagueValue = (typeof SportsLeague)[keyof typeof SportsLeague]
export const SportsGameStatus = Object.freeze({ SCHEDULED: 'SCHEDULED', LIVE: 'LIVE', FINAL: 'FINAL' } as const)
export type SportsGameStatusValue = (typeof SportsGameStatus)[keyof typeof SportsGameStatus]
export const SportsSeasonType = Object.freeze({
	PRESEASON: 'PRESEASON',
	REGULAR: 'REGULAR',
	POSTSEASON: 'POSTSEASON'
} as const)
export type SportsSeasonTypeValue = (typeof SportsSeasonType)[keyof typeof SportsSeasonType]

export const CompactEntityType = Object.freeze({
	PERSON: 'PERSON',
	PAGE: 'PAGE',
	GROUP: 'GROUP',
	INSTAGRAM_ACCOUNT: 'INSTAGRAM_ACCOUNT',
	CALENDAR_EVENT: 'CALENDAR_EVENT'
} as const)
export type CompactEntityTypeValue = (typeof CompactEntityType)[keyof typeof CompactEntityType]
export const CompactEntityActionType = Object.freeze({
	FOLLOW: 'FOLLOW',
	UNFOLLOW: 'UNFOLLOW',
	JOIN: 'JOIN',
	LEAVE: 'LEAVE',
	MESSAGE: 'MESSAGE',
	VIEW_DETAILS: 'VIEW_DETAILS'
} as const)
export type CompactEntityActionTypeValue = (typeof CompactEntityActionType)[keyof typeof CompactEntityActionType]

export const ActionListRowType = Object.freeze({ ACTION: 'ACTION', NAVIGATION: 'NAVIGATION' } as const)
export type ActionListRowTypeValue = (typeof ActionListRowType)[keyof typeof ActionListRowType]

export const SocialEntityItemType = Object.freeze({
	FB_PROFILE: 'FB_PROFILE',
	FB_PAGE: 'FB_PAGE',
	FB_GROUP: 'FB_GROUP',
	IG_PROFILE: 'IG_PROFILE',
	THREADS_PROFILE: 'THREADS_PROFILE'
} as const)
export type SocialEntityItemTypeValue = (typeof SocialEntityItemType)[keyof typeof SocialEntityItemType]

export const SourceApp = Object.freeze({ FACEBOOK: 'FACEBOOK', INSTAGRAM: 'INSTAGRAM', THREADS: 'THREADS' } as const)
export type SourceAppValue = (typeof SourceApp)[keyof typeof SourceApp]
export const PostType = Object.freeze({ PAGE_POST: 'PAGE_POST', GROUP_POST: 'GROUP_POST' } as const)
export type PostTypeValue = (typeof PostType)[keyof typeof PostType]
export const PostOrientation = Object.freeze({ PORTRAIT: 'PORTRAIT', LANDSCAPE: 'LANDSCAPE' } as const)
export type PostOrientationValue = (typeof PostOrientation)[keyof typeof PostOrientation]
export const ProductSourceType = Object.freeze({ CATALOG: 'CATALOG', MARKETPLACE: 'MARKETPLACE' } as const)
export type ProductSourceTypeValue = (typeof ProductSourceType)[keyof typeof ProductSourceType]

export const SearchPlannerStepStatus = Object.freeze({
	PLANNED: 'PLANNED',
	IN_PROGRESS: 'IN_PROGRESS',
	COMPLETED: 'COMPLETED',
	STOPPED: 'STOPPED'
} as const)
export type SearchPlannerStepStatusValue = (typeof SearchPlannerStepStatus)[keyof typeof SearchPlannerStepStatus]
export const OrchestratorSearchEngine = Object.freeze({
	BING: 'BING',
	BRAVE: 'BRAVE',
	GOOGLE: 'GOOGLE',
	HELP_CENTER: 'HELP_CENTER',
	IN_HOUSE: 'IN_HOUSE',
	KSS: 'KSS',
	MASE: 'MASE'
} as const)
export type OrchestratorSearchEngineValue = (typeof OrchestratorSearchEngine)[keyof typeof OrchestratorSearchEngine]

export const ProfessionalConsentStatus = Object.freeze({ ALLOWED: 'ALLOWED', NEEDS_CONSENT: 'NEEDS_CONSENT' } as const)
export type ProfessionalConsentStatusValue = (typeof ProfessionalConsentStatus)[keyof typeof ProfessionalConsentStatus]

export const AccountLinkingIntegration = Object.freeze({
	APPLE_HEALTH: 'APPLE_HEALTH',
	GMAIL: 'GMAIL',
	GOOGLE_CALENDAR: 'GOOGLE_CALENDAR',
	GOOGLE_CONTACTS: 'GOOGLE_CONTACTS',
	GOOGLE_DRIVE: 'GOOGLE_DRIVE',
	GOOGLE_HEALTH_CONNECT: 'GOOGLE_HEALTH_CONNECT',
	OUTLOOK_CALENDAR: 'OUTLOOK_CALENDAR',
	OUTLOOK_CONTACTS: 'OUTLOOK_CONTACTS',
	OUTLOOK_MAIL: 'OUTLOOK_MAIL'
} as const)
export type AccountLinkingIntegrationValue = (typeof AccountLinkingIntegration)[keyof typeof AccountLinkingIntegration]
export const AccountLinkingStatus = Object.freeze({
	INITIATED: 'INITIATED',
	LINKED: 'LINKED',
	UNLINKED: 'UNLINKED'
} as const)
export type AccountLinkingStatusValue = (typeof AccountLinkingStatus)[keyof typeof AccountLinkingStatus]

export const CalendarEventOperation = Object.freeze({ CREATE: 'CREATE', UPDATE: 'UPDATE', DELETE: 'DELETE' } as const)
export type CalendarEventOperationValue = (typeof CalendarEventOperation)[keyof typeof CalendarEventOperation]
export const CalendarEventState = Object.freeze({
	PENDING: 'PENDING',
	CONFIRMED: 'CONFIRMED',
	CANCELLED: 'CANCELLED'
} as const)
export type CalendarEventStateValue = (typeof CalendarEventState)[keyof typeof CalendarEventState]
export const WidgetCtaKind = Object.freeze({ CONFIRM: 'CONFIRM', CANCEL: 'CANCEL', OTHER: 'OTHER' } as const)
export type WidgetCtaKindValue = (typeof WidgetCtaKind)[keyof typeof WidgetCtaKind]
export const WidgetCtaState = Object.freeze({
	PENDING: 'PENDING',
	CONFIRMED: 'CONFIRMED',
	CANCELLED: 'CANCELLED'
} as const)
export type WidgetCtaStateValue = (typeof WidgetCtaState)[keyof typeof WidgetCtaState]

export const MultipleResponseLayoutType = Object.freeze({
	IN_THREAD: 'IN_THREAD',
	BOTTOM_SHEET: 'BOTTOM_SHEET'
} as const)
export type MultipleResponseLayoutTypeValue =
	(typeof MultipleResponseLayoutType)[keyof typeof MultipleResponseLayoutType]

export const ThreadSurfingEntityType = Object.freeze({
	CELEBRITY: 'CELEBRITY',
	INFO_TERM: 'INFO_TERM',
	MOVIE: 'MOVIE',
	RESTAURANT: 'RESTAURANT',
	SPORTS_TEAM: 'SPORTS_TEAM',
	TV_SHOWS: 'TV_SHOWS'
} as const)
export type ThreadSurfingEntityTypeValue = (typeof ThreadSurfingEntityType)[keyof typeof ThreadSurfingEntityType]
export const ThreadSurfingActionType = Object.freeze({
	AI_LOOKUP: 'AI_LOOKUP',
	CONTEXTUAL_MENU: 'CONTEXTUAL_MENU'
} as const)
export type ThreadSurfingActionTypeValue = (typeof ThreadSurfingActionType)[keyof typeof ThreadSurfingActionType]

export const MediaShape = Object.freeze({ CIRCLE: 'CIRCLE', SQUARE: 'SQUARE', VERTICAL: 'VERTICAL' } as const)
export type MediaShapeValue = (typeof MediaShape)[keyof typeof MediaShape]
export const MediaHorizontalAlignment = Object.freeze({ START: 'START', END: 'END' } as const)
export type MediaHorizontalAlignmentValue = (typeof MediaHorizontalAlignment)[keyof typeof MediaHorizontalAlignment]
export const MediaVerticalAlignment = Object.freeze({ TOP: 'TOP', CENTER: 'CENTER' } as const)
export type MediaVerticalAlignmentValue = (typeof MediaVerticalAlignment)[keyof typeof MediaVerticalAlignment]
export const AddonActionAlignment = Object.freeze({ START: 'START', END: 'END' } as const)
export type AddonActionAlignmentValue = (typeof AddonActionAlignment)[keyof typeof AddonActionAlignment]
export const ImageAssetQueryStatus = Object.freeze({
	FETCHING: 'FETCHING',
	FETCHED: 'FETCHED',
	FAILED: 'FAILED'
} as const)
export type ImageAssetQueryStatusValue = (typeof ImageAssetQueryStatus)[keyof typeof ImageAssetQueryStatus]

export const CodeBlockType = Object.freeze({
	DEFAULT: 'DEFAULT',
	COMMENT: 'COMMENT',
	KEYWORD: 'KEYWORD',
	METHOD: 'METHOD',
	NUMBER: 'NUMBER',
	STR: 'STR'
} as const)
export type CodeBlockTypeValue = (typeof CodeBlockType)[keyof typeof CodeBlockType]

export const FollowUpSuggestionCategory = Object.freeze({
	ADD: 'ADD',
	ANIMATE: 'ANIMATE',
	FRAME: 'FRAME',
	LIGHT: 'LIGHT',
	OTHER: 'OTHER',
	RETOUCH: 'RETOUCH',
	SCENE: 'SCENE',
	STYLE: 'STYLE'
} as const)
export type FollowUpSuggestionCategoryValue =
	(typeof FollowUpSuggestionCategory)[keyof typeof FollowUpSuggestionCategory]

export const InformTreatmentRenderingType = Object.freeze({
	GEOBLOCK: 'GEOBLOCK',
	MEDIA_LABEL: 'MEDIA_LABEL',
	POST_COVER: 'POST_COVER',
	POST_LABEL: 'POST_LABEL',
	WARNING_SCREENS: 'WARNING_SCREENS'
} as const)
export type InformTreatmentRenderingTypeValue =
	(typeof InformTreatmentRenderingType)[keyof typeof InformTreatmentRenderingType]

export const UnifiedResponseSectionType = Object.freeze({ REASONING: 'REASONING', RESPONDING: 'RESPONDING' } as const)
export type UnifiedResponseSectionTypeValue =
	(typeof UnifiedResponseSectionType)[keyof typeof UnifiedResponseSectionType]
export const UnifiedResponseMessageGroupKind = Object.freeze({
	COMMENTARY: 'COMMENTARY',
	PRIMARY_RESPONSE: 'PRIMARY_RESPONSE'
} as const)
export type UnifiedResponseMessageGroupKindValue =
	(typeof UnifiedResponseMessageGroupKind)[keyof typeof UnifiedResponseMessageGroupKind]

// AddonActionType se importa de ./airich-sections.js (en el original venía de
// extras.js). Sus valores: COPY_TO_CLIPBOARD, SEND_TO_CHAT, FOLLOW_UP_PROMPT.
export type AddonActionTypeValue = (typeof AddonActionType)[keyof typeof AddonActionType]

// ─── Helpers internos ───────────────────────────────────────────────────────

// Quita las claves `undefined` del objeto (lo muta, como el original) y lo devuelve.
const trimEmpty = (object: Record<string, any>): Record<string, any> => {
	for (const key of Object.keys(object)) {
		if (object[key] === undefined) {
			delete object[key]
		}
	}

	return object
}

// Añade `__typename` a un objeto de campos, quitando los `undefined`.
const typed = (typename: string, fields: Record<string, any>): TypedObject =>
	trimEmpty({ ...fields, __typename: typename })

// Crea un layout AIRich y le mezcla campos extra en su `view_model`.
const layoutSection = (name: string, data: any, viewModelFields: Record<string, any> = {}): MetaAISection => {
	const section = AIRich.newLayout(name, data) as MetaAISection
	Object.assign(section.view_model, trimEmpty({ ...viewModelFields }))
	return section
}

// `{ url, url_fallback }` o `undefined` si no hay valor.
const url = (value: string | undefined, fallback?: string): { url: string; url_fallback: string } | undefined =>
	value === undefined ? undefined : { url: value, url_fallback: fallback ?? value }

// ─── customSection / lugares / mapa ─────────────────────────────────────────

export interface CustomSectionOptions {
	layout?: string
}

/** Sección con typename arbitrario (el cliente despacha solo por `__typename`). */
export const customSection = (
	typename: string,
	fields: Record<string, any> = {},
	{ layout = 'Single' }: CustomSectionOptions = {}
): MetaAISection => {
	if (typeof typename !== 'string' || !typename) {
		throw new TypeError('customSection needs a __typename, that is the only thing the client dispatches on')
	}

	return AIRich.newLayout(layout, typed(typename, fields)) as MetaAISection
}

export interface PlaceOpeningHours {
	day?: string
	time?: string
	open?: string
	close?: string
}

export interface PlaceMarketplaceMetadata {
	price?: string
	salePrice?: string
	unavailable?: boolean
}

export interface PlaceItemOptions {
	id?: string | number
	name?: string
	description?: string
	imageUrl?: string
	itemType?: PlaceDetailsItemTypeValue
	categoryId?: string
	categoryName?: string
	priceLevel?: PlacePriceLevelValue
	openingStatus?: PlaceOpeningStatusValue
	openingHours?: PlaceOpeningHours[]
	rating?: number | string
	latitude?: number
	longitude?: number
	streetAddress?: string
	street?: string
	locality?: string
	region?: string
	country?: string
	postalCode?: string
	timezone?: string
	marketplace?: PlaceMarketplaceMetadata
}

/** Ítem de lugar (mapa). */
export const placeItem = ({
	id,
	name,
	description,
	imageUrl,
	itemType = PlaceDetailsItemType.PLACE,
	categoryId,
	categoryName,
	priceLevel,
	openingStatus,
	openingHours,
	rating,
	latitude,
	longitude,
	streetAddress,
	street,
	locality,
	region,
	country,
	postalCode,
	timezone,
	marketplace
}: PlaceItemOptions = {}): TypedObject =>
	typed('GenAIPlaceDetailsItem', {
		id: id === undefined ? undefined : String(id),
		name,
		description,
		image_url: imageUrl,
		item_type: itemType,
		category:
			categoryId === undefined && categoryName === undefined
				? undefined
				: typed('GenAIPlaceDetailsItemCategory', { category_id: categoryId, display_name: categoryName }),
		price_level: priceLevel,
		opening_status: openingStatus,
		opening_hours: openingHours?.map(hours =>
			typed('GenAIPlaceDetailsItemOpeningHours', {
				day: hours.day,
				time: hours.time,
				open:
					hours.open === undefined ? undefined : typed('GenAIPlaceDetailsItemOpeningHoursTime', { time: hours.open }),
				close:
					hours.close === undefined ? undefined : typed('GenAIPlaceDetailsItemOpeningHoursTime', { time: hours.close })
			})
		),
		rating: rating === undefined ? undefined : typed('GenAIPlaceDetailsItemRating', { avg_rating: Number(rating) }),
		address: trimEmpty({
			latitude,
			longitude,
			street_address: streetAddress,
			street,
			locality,
			region,
			country,
			postal_code: postalCode,
			timezone
		}),
		marketplace_metadata:
			marketplace === undefined
				? undefined
				: typed('GenAIMarketplaceMetadata', {
						price: marketplace.price,
						sale_price: marketplace.salePrice,
						is_unavailable: marketplace.unavailable
					})
	})

export interface MapSectionOptions {
	items?: any[]
	motivation?: string
	staticMapUrl?: string
	staticMapDarkUrl?: string
	queryStatus?: MapQueryStatusValue
}

/** Sección de mapa. */
export const mapSection = ({
	items = [],
	motivation,
	staticMapUrl,
	staticMapDarkUrl,
	queryStatus = MapQueryStatus.FETCHED
}: MapSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAIMapPrimitive', {
			map_query_status: queryStatus,
			static_map:
				staticMapUrl === undefined
					? undefined
					: typed('GenAIMapItemStaticMap', {
							default_url: staticMapUrl,
							dark_theme_url: staticMapDarkUrl ?? staticMapUrl
						}),
			items,
			motivation
		})
	) as MetaAISection

/** Pide permiso de ubicación. */
export const locationPermissionSection = (placeholder = ''): MetaAISection =>
	AIRich.newLayout('Single', typed('GenAILocationPermissionPrimitive', { placeholder })) as MetaAISection

/** Marcador de timestamp. */
export const timestampPlaceholderSection = (placeholder = ''): MetaAISection =>
	AIRich.newLayout('Single', typed('GenAITimestampPlaceholderPrimitive', { placeholder })) as MetaAISection

// ─── Deportes ───────────────────────────────────────────────────────────────

export interface SportsTeamOptions {
	name?: string
	abbreviation?: string
	countryCode?: string
	icon?: string
	iconFallback?: string
}

export interface SportsTeamRecord {
	wins?: number
	losses?: number
	ties?: number
}

export interface SportsVenue {
	name?: string
	city?: string
	state?: string
	country?: string
}

export interface SportsSectionOptions {
	gameId: string | number
	league?: SportsLeagueValue
	status?: SportsGameStatusValue
	statusDetail?: string
	startTime?: number | string
	venue?: SportsVenue
	group?: string
	groupName?: string
	homeTeam?: SportsTeamOptions
	awayTeam?: SportsTeamOptions
	homeScore?: number
	awayScore?: number
	homeRecord?: SportsTeamRecord
	awayRecord?: SportsTeamRecord
	seasonType?: SportsSeasonTypeValue
	week?: number
	contentTypename?: string
}

const sportsTeam = (team: SportsTeamOptions = {}): TypedObject =>
	typed('GenAISportsTeam', {
		name: team.name,
		abbreviation: team.abbreviation,
		country_code: team.countryCode,
		icon:
			team.icon === undefined ? undefined : typed('GenAISportsTeamIcon', { image: url(team.icon, team.iconFallback) })
	})

const sportsRecord = (record: SportsTeamRecord | undefined): TypedObject | undefined =>
	record === undefined
		? undefined
		: typed('GenAISportsTeamRecord', { wins: record.wins, losses: record.losses, ties: record.ties })

/** Sección de deportes (equipos, marcador). Exige `gameId`: el widget se identifica por él. */
export const sportsSection = (
	{
		gameId,
		league = SportsLeague.NFL,
		status = SportsGameStatus.SCHEDULED,
		statusDetail,
		startTime,
		venue,
		group,
		groupName,
		homeTeam,
		awayTeam,
		homeScore,
		awayScore,
		homeRecord,
		awayRecord,
		seasonType,
		week,
		contentTypename = 'GenAIAmericanFootballGameContent'
	}: SportsSectionOptions = {} as SportsSectionOptions
): MetaAISection => {
	if (!gameId) {
		throw new TypeError('sportsSection requires gameId, the widget is keyed on it')
	}

	return AIRich.newLayout(
		'Single',
		typed('GenAISportsWidgetPrimitive', {
			game_id: String(gameId),
			league,
			status,
			status_detail: statusDetail,
			start_time_utc_seconds: startTime === undefined ? undefined : Number(startTime),
			venue:
				venue === undefined
					? undefined
					: typed('GenAISportsVenue', {
							name: venue.name,
							city: venue.city,
							state: venue.state,
							country: venue.country
						}),
			group:
				group === undefined && groupName === undefined
					? undefined
					: typed('GenAISportsGroup', { group_name: groupName ?? group }),
			content: typed(contentTypename, {
				home_team: homeTeam === undefined ? undefined : sportsTeam(homeTeam),
				away_team: awayTeam === undefined ? undefined : sportsTeam(awayTeam),
				home_score: homeScore,
				away_score: awayScore,
				home_record: sportsRecord(homeRecord),
				away_record: sportsRecord(awayRecord),
				season_type: seasonType,
				week
			})
		})
	) as MetaAISection
}

// ─── Vídeo / recordatorio / comentario / entidad compacta ───────────────────

export interface VideoSectionOptions {
	postId?: string | number
	title?: string
	url?: string
	thumbnailUrl?: string
	creator?: string
	avatarUrl?: string
	contentHash?: string
	likes?: number
	comments?: number
	shares?: number
	isVerified?: boolean
	sourceApp?: SourceAppValue
	progressiveUrls?: string[]
	dashManifests?: string[]
}

/** Sección de vídeo. */
export const videoSection = ({
	postId,
	title,
	url: reelsUrl,
	thumbnailUrl,
	creator,
	avatarUrl,
	contentHash,
	likes,
	comments,
	shares,
	isVerified,
	sourceApp,
	progressiveUrls = [],
	dashManifests = []
}: VideoSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAIVideoPrimitive', {
			post_id: postId === undefined ? undefined : String(postId),
			reels_title: title,
			reels_url: reelsUrl,
			thumbnail_url: thumbnailUrl,
			creator,
			avatar_url: avatarUrl,
			content_hash: contentHash,
			likes_count: likes,
			comments_count: comments,
			shares_count: shares,
			is_verified: isVerified,
			source_app: sourceApp,
			video_delivery_response: typed('GenAIVideoDeliveryResponse', {
				progressive_urls: progressiveUrls.map(value =>
					typed('GenAIProgressiveUrlResponse', { progressive_url: value })
				),
				dash_manifests: dashManifests.map(value => typed('GenAIDashManifestResponse', { manifest_xml: value }))
			})
		})
	) as MetaAISection

export interface ReminderSectionOptions {
	reminderId: string | number
	title?: string
	triggerType?: string
	triggerTime?: number | string
	createTime?: number | string
	isDeleted?: boolean
	thumbnailUrl?: string
	fullSizeUrl?: string
	mediaKey?: string
}

/** Sección de recordatorio. Exige `reminderId`. */
export const reminderSection = (
	{
		reminderId,
		title,
		triggerType,
		triggerTime,
		createTime,
		isDeleted,
		thumbnailUrl,
		fullSizeUrl,
		mediaKey
	}: ReminderSectionOptions = {} as ReminderSectionOptions
): MetaAISection => {
	if (!reminderId) {
		throw new TypeError('reminderSection requires reminderId')
	}

	return AIRich.newLayout(
		'Single',
		typed('GenAIReminderPrimitive', {
			reminder_id: String(reminderId),
			title,
			trigger_type: triggerType,
			trigger_time: triggerTime,
			create_time: createTime,
			is_deleted: isDeleted,
			thumbnail_url: thumbnailUrl,
			full_size_url: fullSizeUrl,
			reminder_media_key: mediaKey
		})
	) as MetaAISection
}

export interface CommentSectionOptions {
	text?: string
	url?: string
	actorName?: string
	profileImage?: string
	subtitle?: string
	likes?: number
	replies?: number
	isVerified?: boolean
}

/** Sección de comentario. */
export const commentSection = ({
	text,
	url: commentUrl,
	actorName,
	profileImage,
	subtitle,
	likes,
	replies,
	isVerified
}: CommentSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAICommentPrimitive', {
			comment_text: text,
			comment_url: commentUrl,
			actor_name: actorName,
			profile_image: profileImage,
			subtitle,
			likes_count: likes,
			replies_count: replies,
			is_verified: isVerified
		})
	) as MetaAISection

export interface CompactEntitySectionOptions {
	title?: string
	subtitle?: string
	secondarySubtitle?: string
	image?: string
	entityId?: string | number
	entityUrl?: string
	entityType?: CompactEntityTypeValue
	actionType?: CompactEntityActionTypeValue
	isVerified?: boolean
}

/** Entidad compacta (persona, página, grupo, cuenta de IG, evento). */
export const compactEntitySection = ({
	title,
	subtitle,
	secondarySubtitle,
	image,
	entityId,
	entityUrl,
	entityType = CompactEntityType.PERSON,
	actionType,
	isVerified
}: CompactEntitySectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAICompactEntityPrimitive', {
			title,
			subtitle,
			secondary_subtitle: secondarySubtitle,
			image,
			entity_id: entityId === undefined ? undefined : String(entityId),
			entity_url: entityUrl,
			entity_type: entityType,
			action_type: actionType,
			is_verified: isVerified
		})
	) as MetaAISection

// ─── Lista de acciones ──────────────────────────────────────────────────────

export interface ActionListRowOptions {
	title?: string
	subtitle?: string
	action?: string
	icon?: string
	url?: string
	rowType?: ActionListRowTypeValue
}

/** Fila de lista de acciones. */
export const actionListRow = ({
	title,
	subtitle,
	action,
	icon,
	url: rowUrl,
	rowType = ActionListRowType.ACTION
}: ActionListRowOptions = {}): TypedObject =>
	typed('GenAIActionListRow', {
		title,
		subtitle,
		action,
		icon,
		url: rowUrl,
		row_type: rowType
	})

/** Lista de acciones. */
export const actionListSection = (rows: TypedObject[] = []): MetaAISection =>
	AIRich.newLayout('Single', typed('GenAIActionListPrimitive', { rows })) as MetaAISection

// ─── Planificador de búsqueda ───────────────────────────────────────────────

export interface PlannerOptions {
	sources?: any[]
	steps?: TypedObject[]
	queryUrl?: string
	queryFavicon?: string
	searchEngine?: OrchestratorSearchEngineValue
	facepileFavicons?: string[]
	responseId?: string
}

const plannerFields = ({
	sources = [],
	steps = [],
	queryUrl,
	queryFavicon,
	searchEngine,
	facepileFavicons = [],
	responseId
}: PlannerOptions = {}): Record<string, any> => ({
	response_id: responseId,
	sources,
	steps,
	query_url: queryUrl,
	query_favicon: queryFavicon,
	search_engine: searchEngine,
	facepile_favicons: facepileFavicons
})

export interface PlannerStepOptions {
	title?: string
	instruction?: string
	status?: SearchPlannerStepStatusValue
}

/** Paso del planificador de búsqueda. */
export const plannerStep = ({
	title,
	instruction,
	status = SearchPlannerStepStatus.PLANNED
}: PlannerStepOptions = {}): TypedObject =>
	typed('GenAISearchPlannerStep', {
		title,
		status,
		instruction: instruction === undefined ? undefined : typed('GenAISearchPlannerInstruction', { text: instruction })
	})

/** Planificador de búsqueda. */
export const searchPlannerSection = (options: PlannerOptions = {}): MetaAISection =>
	AIRich.newLayout('Single', typed('GenAISearchPlannerStepsPrimitive', plannerFields(options))) as MetaAISection

/** Resultados de búsqueda v2. */
export const searchResultV2Section = (options: PlannerOptions = {}): MetaAISection =>
	AIRich.newLayout('Single', typed('GenAISearchResultV2Primitive', plannerFields(options))) as MetaAISection

export interface PlannerSnippetSectionOptions {
	header?: string
	currentStep?: number
	totalSteps?: number
	status?: SearchPlannerStepStatusValue
}

/** Fragmento de progreso del plan. */
export const plannerSnippetSection = ({
	header,
	currentStep,
	totalSteps,
	status = SearchPlannerStepStatus.IN_PROGRESS
}: PlannerSnippetSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAISearchPlannerStepSnippetPrimitive', {
			header,
			current_step: currentStep,
			total_steps: totalSteps,
			status
		})
	) as MetaAISection

export interface ChainOfThoughtSectionOptions {
	header?: string
	subtitle?: string
	plannerState?: string
	imageArtifacts?: any[]
	text?: string
}

/** Cadena de pensamiento. */
export const chainOfThoughtSection = ({
	header,
	subtitle,
	plannerState,
	imageArtifacts,
	text
}: ChainOfThoughtSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAIChainOfThoughtStepPrimitive', {
			header,
			subtitle,
			planner_state: plannerState,
			image_artifacts: imageArtifacts,
			markdown_text: text === undefined ? undefined : typed('GenAIChainOfThoughtStepMarkdownText', { text })
		})
	) as MetaAISection

export interface SearchAdSectionOptions {
	storyId?: string | number
	actorName?: string
	actorImageUrl?: string
	imageUrl?: string
	message?: string
}

/** Anuncio en búsqueda. */
export const searchAdSection = ({
	storyId,
	actorName,
	actorImageUrl,
	imageUrl,
	message
}: SearchAdSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAISearchAdPrimitive', {
			story_id: storyId === undefined ? undefined : String(storyId),
			actor_name: actorName,
			actor_image_url: actorImageUrl,
			image_url: imageUrl,
			message
		})
	) as MetaAISection

// ─── Transparencia ──────────────────────────────────────────────────────────

export interface TransparencySignalOptions {
	id?: string | number
	signalType?: string
	value?: any
	memory?: any
}

/** Señal de transparencia. */
export const transparencySignal = ({ id, signalType, value, memory }: TransparencySignalOptions = {}): TypedObject =>
	typed('GenAIP13nUiSignalValue', {
		id: id === undefined ? undefined : String(id),
		signal_type: signalType,
		value,
		memory
	})

export interface TransparencySectionOptions {
	annotation?: string
	signals?: TypedObject[]
	responseId?: string
}

/** Sección de transparencia. */
export const transparencySection = ({
	annotation,
	signals = [],
	responseId
}: TransparencySectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAIP13NTransparencyPrimitive', {
			annotation,
			signals: typed('GenAIP13nUiSignals', { signals }),
			response_id: responseId
		})
	) as MetaAISection

// ─── Consentimiento profesional / vinculación de cuentas ────────────────────

export interface ProfessionalConsentSectionOptions {
	title?: string
	body?: string
	status?: ProfessionalConsentStatusValue
	providerLabel?: string
	providerIconUrl?: string
	ctaLabel?: string
	allowedLabel?: string
	allowedCtaLabel?: string
	allowedProviderLabel?: string
	allowedDescription?: string
	description?: string
	primaryLabel?: string
	secondaryLabel?: string
	subtitle?: string
	originalPrompt?: string
	learnMoreLabel?: string
	learnMoreUrl?: string
}

/** Consentimiento profesional. */
export const professionalConsentSection = ({
	title,
	body,
	status = ProfessionalConsentStatus.NEEDS_CONSENT,
	providerLabel,
	providerIconUrl,
	ctaLabel,
	allowedLabel,
	allowedCtaLabel,
	allowedProviderLabel,
	allowedDescription,
	description,
	primaryLabel,
	secondaryLabel,
	subtitle,
	originalPrompt,
	learnMoreLabel,
	learnMoreUrl
}: ProfessionalConsentSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAIProfessionalConsentPrimitive', {
			title,
			body,
			subtitle,
			description,
			status,
			provider_label: providerLabel,
			provider_icon_url: providerIconUrl,
			cta_label: ctaLabel,
			allowed_label: allowedLabel,
			allowed_cta_label: allowedCtaLabel,
			allowed_provider_label: allowedProviderLabel,
			allowed_description: allowedDescription,
			primary_label: primaryLabel,
			secondary_label: secondaryLabel,
			original_prompt: originalPrompt,
			learn_more_label: learnMoreLabel,
			learn_more_url: learnMoreUrl
		})
	) as MetaAISection

export interface AccountLinkingAppOptions {
	label?: string
	integrationFbid?: string | number
	integrationSlug?: string
	iconUrl?: string
}

/** App para vincular cuenta. */
export const accountLinkingApp = ({
	label,
	integrationFbid,
	integrationSlug,
	iconUrl
}: AccountLinkingAppOptions = {}): TypedObject =>
	typed('GenAI3PAccountLinkingBottomsheetAppItem', {
		label,
		integration_fbid: integrationFbid === undefined ? undefined : String(integrationFbid),
		integration_slug: integrationSlug,
		icon_url: iconUrl
	})

export interface AccountLinkingSectionOptions {
	title?: string
	subtitle?: string
	imageUrl?: string
	ctaLabel?: string
	ctaUrl?: string
	originalPrompt?: string
	integrationType?: AccountLinkingIntegrationValue
	integrationStatus?: AccountLinkingStatusValue
	integrationId?: string | number
	apps?: TypedObject[]
}

/** Sección de vinculación de cuenta. */
export const accountLinkingSection = ({
	title,
	subtitle,
	imageUrl,
	ctaLabel,
	ctaUrl,
	originalPrompt,
	integrationType = AccountLinkingIntegration.GOOGLE_CALENDAR,
	integrationStatus = AccountLinkingStatus.UNLINKED,
	integrationId,
	apps
}: AccountLinkingSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAI3PAccountLinkingUpsellPrimitive', {
			title,
			subtitle,
			image_url: imageUrl,
			cta_label: ctaLabel,
			cta_url: ctaUrl,
			original_prompt: originalPrompt,
			integration_type: integrationType,
			integration_status: integrationStatus,
			integration_id: integrationId === undefined ? undefined : String(integrationId),
			bottomsheet: apps === undefined ? undefined : typed('GenAI3PAccountLinkingBottomsheet', { apps })
		})
	) as MetaAISection

// ─── Calendario ─────────────────────────────────────────────────────────────

export interface CalendarAttendee {
	email?: string
	displayName?: string
	// Alias que acepta el original (`displayName ?? name`).
	name?: string
}

export interface CalendarEventOptions {
	title?: string
	startTime?: number | string
	endTime?: number | string
	location?: string
	description?: string
	recurrenceText?: string
	deeplink?: string
	attendees?: CalendarAttendee[]
}

/** Evento de calendario. */
export const calendarEvent = ({
	title,
	startTime,
	endTime,
	location,
	description,
	recurrenceText,
	deeplink,
	attendees = []
}: CalendarEventOptions = {}): TypedObject =>
	typed('GenAI3PExtCalendarEventItem', {
		title,
		start_time: startTime,
		end_time: endTime,
		location,
		description,
		recurrence_text: recurrenceText,
		deeplink,
		attendees: attendees.map(attendee =>
			typed('GenAI3PExtCalendarAttendee', {
				email: attendee.email,
				display_name: attendee.displayName ?? attendee.name
			})
		)
	})

export interface CalendarWidgetDateSection {
	date?: string
	events?: TypedObject[]
}

export interface CalendarWidgetCta {
	label?: string
	kind?: WidgetCtaKindValue
	state?: WidgetCtaStateValue
	toolCallId?: string
	toolName?: string
	analyticsAction?: string
}

export interface CalendarWidgetSectionOptions {
	title?: string
	iconUrls?: string[]
	sections?: CalendarWidgetDateSection[]
	ctas?: CalendarWidgetCta[]
	toast?: string
}

/** Widget de calendario con CTAs. */
export const calendarWidgetSection = ({
	title,
	iconUrls = [],
	sections = [],
	ctas = [],
	toast
}: CalendarWidgetSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAI3PExtWidgetPrimitive', {
			header: typed('GenAI3PExtWidgetStandardHeader', { title, leading_items: iconUrls }),
			sections: sections.map(section =>
				typed('GenAI3PExtCalendarDateSection', {
					date: section.date,
					events: typed('GenAI3PExtCalendarEventList', { events: section.events ?? [] })
				})
			),
			ctas: ctas.map(cta =>
				typed('GenAI3PExtWidgetCTA', {
					label: cta.label,
					kind: cta.kind ?? WidgetCtaKind.CONFIRM,
					state: cta.state ?? WidgetCtaState.PENDING,
					tool_call_id: cta.toolCallId,
					tool_name: cta.toolName,
					analytics_action: cta.analyticsAction
				})
			),
			toast: toast === undefined ? undefined : typed('GenAI3PExtWidgetToast', { label: toast })
		})
	) as MetaAISection

// ─── Sugerencias / medios / fuentes ─────────────────────────────────────────

export interface ChainingSuggestionSectionOptions {
	promptText?: string
	title?: string
	imageUri?: string
	externalConversationId?: string
	topic?: string
	cardId?: string
}

/** Sugerencia encadenada (tocar → nuevo turno con ese prompt). */
export const chainingSuggestionSection = ({
	promptText,
	title,
	imageUri,
	externalConversationId,
	topic,
	cardId
}: ChainingSuggestionSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAIChainingSuggestionPrimitive', {
			prompt_text: promptText,
			title,
			image_uri: imageUri,
			external_conversation_id: externalConversationId,
			topic,
			card_id: cardId
		})
	) as MetaAISection

export interface FollowUpPill {
	promptText?: string
	category?: FollowUpSuggestionCategoryValue
}

export interface MediaItemOptions {
	previewUrl?: string
	fullUrl?: string
	darkPreviewUrl?: string
	darkFullUrl?: string
	source?: string
	contentHash?: string
	assetQueryStatus?: ImageAssetQueryStatusValue
	followUpPills?: (string | FollowUpPill)[]
}

/** Ítem de medio. */
export const mediaItem = ({
	previewUrl,
	fullUrl,
	darkPreviewUrl,
	darkFullUrl,
	source,
	contentHash,
	assetQueryStatus = ImageAssetQueryStatus.FETCHED,
	followUpPills = []
}: MediaItemOptions = {}): TypedObject =>
	typed('GenAIMediaItem', {
		preview_image: url(previewUrl),
		full_image: url(fullUrl),
		dark_mode_preview_image: url(darkPreviewUrl),
		dark_mode_full_image: url(darkFullUrl),
		source,
		content_hash: contentHash,
		asset_query_status: assetQueryStatus,
		follow_up_pills: followUpPills.map(pill =>
			typed('GenAIFollowUpSuggestionPillPrimitive', {
				prompt_text: typeof pill === 'string' ? pill : pill.promptText,
				category:
					typeof pill === 'string'
						? FollowUpSuggestionCategory.OTHER
						: (pill.category ?? FollowUpSuggestionCategory.OTHER)
			})
		)
	})

/** Rejilla de medios (layout `Grid`). */
export const mediaGridSection = (items: TypedObject[] = []): MetaAISection =>
	AIRich.newLayout('Grid', items) as MetaAISection

export interface ContextualSource {
	uri?: string
	url?: string
	displayName?: string
	title?: string
	favicon?: string
}

/** Fuentes contextuales. */
export const contextualSourcesSection = (sources: ContextualSource[] = []): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAIContextualSourcesViewModel', {
			contextual_sources: sources.map(source =>
				trimEmpty({
					uri: source.uri ?? source.url,
					display_name: source.displayName ?? source.title,
					favicon_uri: source.favicon
				})
			)
		})
	) as MetaAISection

// ─── Entidades (hilos, social, lugar, producto) ────────────────────────────

export interface ThreadSurfingPrompt {
	prompt?: string
	promptId?: string | number
}

export interface ThreadSurfingItemOptions {
	entity?: string
	entityType?: ThreadSurfingEntityTypeValue
	prompts?: (string | ThreadSurfingPrompt)[]
}

/** Ítem de navegación por hilos. */
export const threadSurfingItem = ({
	entity,
	entityType = ThreadSurfingEntityType.INFO_TERM,
	prompts = []
}: ThreadSurfingItemOptions = {}): TypedObject =>
	typed('GenAIThreadSurfingItem', {
		entity,
		entity_type: entityType,
		prompts: prompts.map((prompt, index) =>
			typed('GenAIThreadSurfingPrompt', {
				prompt: typeof prompt === 'string' ? prompt : prompt.prompt,
				prompt_id: typeof prompt === 'string' ? String(index) : String(prompt.promptId ?? index)
			})
		)
	})

export interface SocialEntityItemOptions {
	entityId?: string | number
	name?: string
	fullName?: string
	pictureUrl?: string
	entityUrl?: string
	entityType?: SocialEntityItemTypeValue
	isVerified?: boolean
}

/** Entidad social. */
export const socialEntityItem = ({
	entityId,
	name,
	fullName,
	pictureUrl,
	entityUrl,
	entityType,
	isVerified
}: SocialEntityItemOptions = {}): TypedObject =>
	typed('GenAISocialEntityItem', {
		entity_id: entityId === undefined ? undefined : String(entityId),
		entity_name: name,
		entity_full_name: fullName,
		entity_picture_url: pictureUrl,
		entity_url: entityUrl,
		entity_type: entityType,
		is_verified: isVerified
	})

export interface PlaceEntityItemOptions {
	placeId?: string | number
	name?: string
	imageUrl?: string
	motivation?: string
}

/** Entidad de lugar. */
export const placeEntityItem = ({ placeId, name, imageUrl, motivation }: PlaceEntityItemOptions = {}): TypedObject =>
	typed('GenAIPlaceEntityItem', {
		place_id: placeId === undefined ? undefined : String(placeId),
		name,
		image_url: imageUrl,
		motivation
	})

export interface ProductEntityItemOptions {
	productId?: string | number
	title?: string
	productUrl?: string
	imageUrl?: string
	additionalImages?: string[]
	price?: string
	salePrice?: string
	brand?: string
	sourceType?: ProductSourceTypeValue
	isUnavailable?: boolean
	adTrackingCode?: string
}

/** Entidad de producto. */
export const productEntityItem = ({
	productId,
	title,
	productUrl,
	imageUrl,
	additionalImages = [],
	price,
	salePrice,
	brand,
	sourceType = ProductSourceType.CATALOG,
	isUnavailable,
	adTrackingCode
}: ProductEntityItemOptions = {}): TypedObject =>
	typed('GenAIProductEntityItem', {
		product_id: productId === undefined ? undefined : String(productId),
		title,
		product_url: productUrl,
		image: url(imageUrl),
		additional_images: additionalImages.map(value => url(value)),
		price,
		sale_price: salePrice,
		brand,
		source_type: sourceType,
		is_unavailable: isUnavailable,
		ad_tracking_code: adTrackingCode
	})

export interface SideBySideSurveyItemOptions {
	surveyId?: string | number
	threadId?: string | number
	botId?: string | number
	responseOtid?: string
	responseTimestampMs?: number
	simonSessionFbid?: string
	tessaSessionFbid?: string
	testArmName?: string
}

/** Ítem de encuesta lado a lado. */
export const sideBySideSurveyItem = ({
	surveyId,
	threadId,
	botId,
	responseOtid,
	responseTimestampMs,
	simonSessionFbid,
	tessaSessionFbid,
	testArmName
}: SideBySideSurveyItemOptions = {}): TypedObject =>
	typed('GenAISideBySideSurveyItem', {
		survey_id: surveyId === undefined ? undefined : String(surveyId),
		thread_id: threadId === undefined ? undefined : String(threadId),
		bot_id: botId === undefined ? undefined : String(botId),
		response_otid: responseOtid,
		response_timestamp_ms: responseTimestampMs,
		simon_session_fbid: simonSessionFbid,
		tessa_session_fbid: tessaSessionFbid,
		test_arm_name: testArmName
	})

// ─── Respuestas múltiples / Bloom / addon actions ───────────────────────────

export interface MultipleResponseSectionOptions {
	layoutType?: MultipleResponseLayoutTypeValue
	survey?: any
}

/** Varias respuestas (encuesta). */
export const multipleResponseSection = (
	responses: any[] = [],
	{ layoutType = MultipleResponseLayoutType.IN_THREAD, survey }: MultipleResponseSectionOptions = {}
): MetaAISection => layoutSection('MultipleResponse', responses, { layout_type: layoutType, survey_metadata: survey })

/** Tarjeta Bloom de IG (`IGSuggestedBloomCard`). */
export const bloomCardSection = (primitives: any[] = []): MetaAISection =>
	AIRich.newLayout('IGSuggestedBloomCard', primitives) as MetaAISection

const ADDON_ACTION_UNSUPPORTED_PRIMITIVES = Object.freeze(['GenAIFooterActionPrimitive'])

export interface AddonActionSectionOptions {
	actionType: AddonActionTypeValue
	alignment?: AddonActionAlignmentValue
}

/**
 * Acciones addon (copiar, enviar al chat, follow-up) sobre primitivas.
 * Exige un `actionType` válido y al menos una primitiva; las primitivas de
 * pie (`GenAIFooterActionPrimitive`) no se pueden usar aquí: dejan el botón
 * vacío y el destinatario cierra el mensaje de forma forzosa.
 */
export const addonActionSection = (
	primitives: TypedObject[] = [],
	{ actionType, alignment = AddonActionAlignment.END }: AddonActionSectionOptions
): MetaAISection => {
	if (!Object.values(AddonActionType).includes(actionType)) {
		throw new TypeError('addonActionSection actionType must be one of ' + Object.values(AddonActionType).join(', '))
	}

	if (!Array.isArray(primitives) || primitives.length === 0) {
		throw new TypeError(
			'addonActionSection needs at least one overlay button primitive; an empty AddonAction overlay force-closes the recipient'
		)
	}

	for (const primitive of primitives) {
		if (primitive && ADDON_ACTION_UNSUPPORTED_PRIMITIVES.includes(primitive.__typename)) {
			throw new TypeError(
				'addonActionSection cannot render ' +
					primitive.__typename +
					'; AddonAction is an overlay whose buttons need a label or icon, and this primitive leaves the button empty so the recipient force-closes. Forward a real Meta AI AddonAction with forwardRichResponse instead of synthesizing one'
			)
		}
	}

	return layoutSection('AddonAction', primitives, { addon_action_type: actionType, addon_action_alignment: alignment })
}

// ─── Upsell de cuota ────────────────────────────────────────────────────────

export const QuotaUpsellMeterUsageType = Object.freeze({ META_AI_THINK_HARD: 'META_AI_THINK_HARD' } as const)
export type QuotaUpsellMeterUsageTypeValue = (typeof QuotaUpsellMeterUsageType)[keyof typeof QuotaUpsellMeterUsageType]

export interface QuotaUpsellButtonOptions {
	label?: string
	action?: string
	deeplink?: string
}

/** Botón de upsell de cuota. */
export const quotaUpsellButton = ({ label, action, deeplink }: QuotaUpsellButtonOptions = {}): TypedObject =>
	typed('GenAIMetaSubsQuotaUpsellButton', { label, action, deeplink })

export interface QuotaUpsellSectionOptions {
	title?: string
	body?: string
	bodyLine1?: string
	bodyLine2?: string
	meterUsageType?: QuotaUpsellMeterUsageTypeValue
	benefitType?: string
	buttons?: TypedObject[]
}

/** Sección de upsell de cuota. */
export const quotaUpsellSection = ({
	title,
	body,
	bodyLine1,
	bodyLine2,
	meterUsageType,
	benefitType,
	buttons = []
}: QuotaUpsellSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAIMetaSubsQuotaUpsellPrimitive', {
			title,
			body,
			body_line1: bodyLine1,
			body_line2: bodyLine2,
			meter_usage_type: meterUsageType,
			benefit_type: benefitType,
			buttons: buttons.length ? buttons : undefined
		})
	) as MetaAISection

// ─── Quiz ───────────────────────────────────────────────────────────────────

export interface QuizQuestionOptions {
	question?: string
	options?: string[]
	correctIndices?: number[]
	explanation?: string
	hints?: string[]
}

/** Pregunta de quiz. */
export const quizQuestion = ({
	question,
	options = [],
	correctIndices = [],
	explanation,
	hints = []
}: QuizQuestionOptions = {}): TypedObject =>
	typed('GenAIQuizQuestion', {
		question,
		options: options.length ? options : undefined,
		correct_indices: correctIndices.length ? correctIndices : undefined,
		explanation,
		hints: hints.length ? hints : undefined
	})

export interface QuizSectionOptions {
	title?: string
	subject?: string
	questions?: (TypedObject | QuizQuestionOptions)[]
}

/** Sección de quiz. Acepta preguntas ya tipadas o en crudo. */
export const quizSection = ({ title, subject, questions = [] }: QuizSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAIQuizPrimitive', {
			title,
			subject,
			questions: questions.map(question =>
				question && (question as TypedObject).__typename ? question : quizQuestion(question as QuizQuestionOptions)
			)
		})
	) as MetaAISection

// ─── Grupo de acciones ──────────────────────────────────────────────────────

export interface ActionGroupButtonOptions {
	actionId?: string
	clientActionId?: string
	label?: string
	deeplink?: string
	deeplinkUrl?: string
	androidDeeplinkUrl?: string
}

/** Botón de grupo de acciones. */
export const actionGroupButton = ({
	actionId,
	clientActionId,
	label,
	deeplink,
	deeplinkUrl,
	androidDeeplinkUrl
}: ActionGroupButtonOptions = {}): TypedObject =>
	typed('GenAIActionButton', {
		action_id: actionId,
		client_action_id: clientActionId,
		label,
		deeplink,
		deeplink_url: deeplinkUrl,
		android_deeplink_url: androidDeeplinkUrl
	})

export interface ActionGroupSectionOptions {
	groupId?: string
	recommendedActionId?: string
	buttons?: (TypedObject | ActionGroupButtonOptions)[]
}

/** Grupo de botones de acción. Acepta botones ya tipados o en crudo. */
export const actionGroupSection = ({
	groupId,
	recommendedActionId,
	buttons = []
}: ActionGroupSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAIActionGroupPrimitive', {
			group_id: groupId,
			recommended_action_id: recommendedActionId,
			buttons: buttons.map(button =>
				button && (button as TypedObject).__typename ? button : actionGroupButton(button as ActionGroupButtonOptions)
			)
		})
	) as MetaAISection

// ─── Comparativa fusionada ──────────────────────────────────────────────────

export interface FusedComparisonCtaOptions {
	label?: string
	uri?: string
}

/** CTA de comparación fusionada. */
export const fusedComparisonCta = ({ label, uri }: FusedComparisonCtaOptions = {}): TypedObject =>
	typed('GenAIFusedComparisonCTA', { label, uri })

export interface FusedComparisonColumnOptions {
	productId?: string | number
	title?: string
	productUrl?: string
	merchant?: string
	image?: string
	price?: string
	originalPrice?: string
	cta?: TypedObject | FusedComparisonCtaOptions
}

/** Columna de comparación. Acepta el CTA ya tipado o en crudo. */
export const fusedComparisonColumn = ({
	productId,
	title,
	productUrl,
	merchant,
	image,
	price,
	originalPrice,
	cta
}: FusedComparisonColumnOptions = {}): TypedObject =>
	typed('GenAIFusedComparisonColumn', {
		product_id: productId === undefined ? undefined : String(productId),
		title,
		product_url: productUrl,
		merchant,
		image,
		price,
		original_price: originalPrice,
		cta:
			cta && (cta as TypedObject).__typename
				? cta
				: cta
					? fusedComparisonCta(cta as FusedComparisonCtaOptions)
					: undefined
	})

export interface FusedComparisonRowOptions {
	label?: string
	cells?: any[]
}

/** Fila de comparación. */
export const fusedComparisonRow = ({ label, cells = [] }: FusedComparisonRowOptions = {}): TypedObject =>
	typed('GenAIFusedComparisonRow', {
		label,
		cells: cells.length ? cells : undefined
	})

export interface FusedComparisonSectionOptions {
	columns?: (TypedObject | FusedComparisonColumnOptions)[]
	rows?: (TypedObject | FusedComparisonRowOptions)[]
	labelColumnIndex?: number
	pinLabelColumn?: boolean
}

/** Tabla comparativa fusionada. Acepta columnas/filas ya tipadas o en crudo. */
export const fusedComparisonSection = ({
	columns = [],
	rows = [],
	labelColumnIndex,
	pinLabelColumn
}: FusedComparisonSectionOptions = {}): MetaAISection =>
	AIRich.newLayout(
		'Single',
		typed('GenAIFusedComparisonTablePrimitive', {
			columns: columns.map(column =>
				column && (column as TypedObject).__typename
					? column
					: fusedComparisonColumn(column as FusedComparisonColumnOptions)
			),
			rows: rows.map(row =>
				row && (row as TypedObject).__typename ? row : fusedComparisonRow(row as FusedComparisonRowOptions)
			),
			label_column_index: labelColumnIndex,
			pin_label_column: pinLabelColumn
		})
	) as MetaAISection

// ─── Verificación y reenvío de respuestas ricas firmadas ────────────────────

export interface SignedRichResponse {
	richResponseMessage: any
	botMetadata: any
	botJid: string | undefined
	unifiedResponseBytes: Buffer | undefined
	proof: any
	hasProof: boolean
}

export interface ForwardRichResponseOptions {
	quoted?: any
	contextInfo?: Record<string, any>
	messageId?: string
	additionalNodes?: any[]
	forwardWrapper?: boolean
	[key: string]: any
}

// Acepta Buffer, Uint8Array o base64 (string); `undefined`/`null` → `undefined`.
const toBytes = (value: any): Buffer | undefined => {
	if (value === undefined || value === null) {
		return undefined
	}

	if (Buffer.isBuffer(value)) {
		return Buffer.from(value)
	}

	if (value instanceof Uint8Array) {
		return Buffer.from(value)
	}

	return Buffer.from(String(value), 'base64')
}

// Extrae el richResponseMessage de un mensaje (directo o dentro de
// botForwardedMessage). Sin richResponseMessage devuelve `undefined`s.
const richResponseOf = (msg: any): { message: any; richResponseMessage: any } => {
	const message = msg?.message ?? msg
	if (!message) {
		return { message: undefined, richResponseMessage: undefined }
	}

	const inner = message.botForwardedMessage?.message ?? message.botForwardedMessage ?? message
	return { message, richResponseMessage: inner?.richResponseMessage }
}

/**
 * Extrae la respuesta rica firmada de un mensaje: el mensaje rico, sus
 * metadatos de bot, la prueba de firma del caso de uso WA_BOT_MSG y los
 * bytes de la respuesta unificada. Devuelve `null` si no es una respuesta
 * rica. No verifica nada: solo lee.
 */
export const readSignedRichResponse = (msg: any): SignedRichResponse | null => {
	const { message, richResponseMessage } = richResponseOf(msg)
	if (!richResponseMessage) {
		return null
	}

	const botMetadata = message.messageContextInfo?.botMetadata
	const proofs = botMetadata?.verificationMetadata?.proofs ?? []
	const proof = proofs.find((item: any) => Number(item?.useCase) === BOT_SIGNATURE_USE_CASE_WA_BOT_MSG)
	const data = toBytes(richResponseMessage.unifiedResponse?.data)
	return {
		richResponseMessage,
		botMetadata,
		botJid: richResponseMessage.contextInfo?.forwardedAiBotMessageInfo?.botJid,
		unifiedResponseBytes: data,
		proof,
		hasProof: !!(proof?.signature?.length && proof?.certificateChain?.length && data?.length)
	}
}

/**
 * Verifica la firma de una respuesta rica (cadena de certificados + firma
 * ECDSA, vía bot-signature.ts). Sin respuesta rica devuelve
 * `{ status: 'failed', reason: 'not a rich response' }`.
 */
export const verifyRichResponseSignature = (
	msg: any,
	{ at }: { at?: number } = {}
): ReturnType<typeof verifyBotSignature> | { status: string; reason: string } => {
	const signed = readSignedRichResponse(msg)
	if (!signed) {
		return { status: 'failed', reason: 'not a rich response' }
	}

	return verifyBotSignature({
		botJid: signed.botJid,
		unifiedResponseBytes: signed.unifiedResponseBytes,
		proof: signed.proof,
		at
	})
}

/**
 * Reenvía una respuesta rica verificada tal cual llegó (sin re-firmar ni
 * modificar su contenido): clona el richResponseMessage, conserva sus bytes
 * de respuesta unificada, aplica el `contextInfo`/`quoted` dados y lo
 * envuelve con `AIRich.wrapRichResponse`. Exige un mensaje con
 * richResponseMessage.
 */
export const forwardRichResponse = async (
	sock: SocketClient,
	jid: string,
	msg: any,
	{
		quoted,
		contextInfo,
		messageId,
		additionalNodes = [],
		forwardWrapper = true,
		...options
	}: ForwardRichResponseOptions = {}
): Promise<WAMessage> => {
	const signed = readSignedRichResponse(msg)
	if (!signed) {
		throw new TypeError('forwardRichResponse needs a message carrying a richResponseMessage')
	}

	const { richResponseMessage, botMetadata } = signed
	const relayed: Record<string, any> = {
		...structuredClone(richResponseMessage),
		unifiedResponse:
			signed.unifiedResponseBytes === undefined
				? richResponseMessage.unifiedResponse
				: { data: signed.unifiedResponseBytes },
		contextInfo: {
			...structuredClone(richResponseMessage.contextInfo ?? {}),
			...(contextInfo ?? {}),
			...(quoted
				? {
						stanzaId: quoted.key?.id ?? quoted.id,
						participant: quoted.key?.participant ?? quoted.participant ?? quoted.key?.remoteJid,
						quotedMessage: quoted.message ?? quoted
					}
				: {})
		}
	}
	const content = {
		...(botMetadata
			? { messageContextInfo: structuredClone(msg?.message?.messageContextInfo ?? msg?.messageContextInfo ?? {}) }
			: {}),
		...AIRich.wrapRichResponse(relayed, forwardWrapper)
	}
	const built = generateWAMessageFromContent(
		jid,
		content as WAMessageContent,
		{ messageId, ...options } as MessageGenerationOptionsFromContent
	)
	await sock.relayMessage(jid, built.message!, { messageId: built.key.id, additionalNodes })
	return built
}
