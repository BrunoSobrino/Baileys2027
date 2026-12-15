import type { Readable } from 'stream'
import type { URL } from 'url'
import { proto } from '../../WAProto/index.js'
import type { MediaType } from '../Defaults'
import type { BinaryNode } from '../WABinary'
import type { GroupMetadata } from './GroupMetadata'
import type { CacheStore } from './Socket'

// export the WAMessage Prototypes
export { proto as WAProto }
export type WAMessage = proto.IWebMessageInfo & {
	key: WAMessageKey
	messageStubParameters?: any
	category?: string
	retryCount?: number
}
export type WAMessageContent = proto.IMessage
export type WAContactMessage = proto.Message.IContactMessage
export type WAContactsArrayMessage = proto.Message.IContactsArrayMessage
/**
 * Clave de un mensaje. En grupo/status el autor va dentro de la clave
 * (`participant`, forma canónica según el `addressing_mode` del grupo:
 * LID en grupos `lid`, PN en grupos `pn`), igual en mensajes recibidos
 * y en los devueltos por `sendMessage`; ahí el `participant` de fuera
 * de la clave (`WebMessageInfo.participant`) es solo un espejo del
 * mismo valor por compatibilidad. `participantAlt`/`remoteJidAlt`/
 * `addressingMode` son campos locales: no existen en el proto
 * `MessageKey` y no viajan al editar/borrar, donde solo va un único
 * `participant` ya resuelto a la forma canónica.
 */
export type WAMessageKey = proto.IMessageKey & {
	remoteJidAlt?: string
	remoteJidUsername?: string
	participantAlt?: string
	participantUsername?: string
	server_id?: string
	addressingMode?: string
	isViewOnce?: boolean // TODO: remove out of the message key, place in WebMessageInfo
}
export type WATextMessage = proto.Message.IExtendedTextMessage
export type WAContextInfo = proto.IContextInfo
export type WALocationMessage = proto.Message.ILocationMessage
export type WAGenericMediaMessage =
	| proto.Message.IVideoMessage
	| proto.Message.IImageMessage
	| proto.Message.IAudioMessage
	| proto.Message.IDocumentMessage
	| proto.Message.IStickerMessage
export const WAMessageStubType = proto.WebMessageInfo.StubType
export const WAMessageStatus = proto.WebMessageInfo.Status
import type { ILogger } from '../Utils/logger'
export type WAMediaPayloadURL = { url: URL | string }
export type WAMediaPayloadStream = { stream: Readable }
export type WAMediaUpload = Buffer | WAMediaPayloadStream | WAMediaPayloadURL
/** Set of message types that are supported by the library */
export type MessageType = Exclude<keyof proto.Message, `_${string}`>

export enum WAMessageAddressingMode {
	PN = 'pn',
	LID = 'lid'
}

export type MessageWithContextInfo =
	| 'imageMessage'
	| 'contactMessage'
	| 'locationMessage'
	| 'extendedTextMessage'
	| 'documentMessage'
	| 'audioMessage'
	| 'videoMessage'
	| 'call'
	| 'contactsArrayMessage'
	| 'liveLocationMessage'
	| 'templateMessage'
	| 'stickerMessage'
	| 'groupInviteMessage'
	| 'templateButtonReplyMessage'
	| 'productMessage'
	| 'listMessage'
	| 'orderMessage'
	| 'listResponseMessage'
	| 'buttonsMessage'
	| 'buttonsResponseMessage'
	| 'interactiveMessage'
	| 'interactiveResponseMessage'
	| 'pollCreationMessage'
	| 'requestPhoneNumberMessage'
	| 'messageHistoryBundle'
	| 'eventMessage'
	| 'newsletterAdminInviteMessage'
	| 'albumMessage'
	| 'stickerPackMessage'
	| 'pollResultSnapshotMessage'
	| 'messageHistoryNotice'

export type DownloadableMessage = { mediaKey?: Uint8Array | null; directPath?: string | null; url?: string | null }

export type MessageReceiptType =
	| 'read'
	| 'read-self'
	| 'hist_sync'
	| 'peer_msg'
	| 'sender'
	| 'inactive'
	| 'played'
	| undefined

export type MediaConnInfo = {
	auth: string
	ttl: number
	hosts: { hostname: string; maxContentLengthBytes: number }[]
	fetchDate: Date
}

export interface WAUrlInfo {
	'canonical-url': string
	'matched-text': string
	title: string
	description?: string
	jpegThumbnail?: Buffer
	highQualityThumbnail?: proto.Message.IImageMessage
	originalThumbnailUrl?: string
	/** ancho al que se reescala la miniatura de `originalThumbnailUrl` (por defecto 640) */
	thumbnailWidth?: number
	/**
	 * Si es `false`, no se sube la miniatura en alta calidad de
	 * `originalThumbnailUrl` (solo se deja la miniatura pequeña).
	 * Por defecto se sube cuando hay función de subida.
	 */
	generateHighQualityLinkPreview?: boolean
}

// types to generate WA messages
type Mentionable = {
	/** list of jids that are mentioned in the accompanying text */
	mentions?: string[]
	/** mention all */
	mentionAll?: boolean
}
type Contextable = {
	/** add contextInfo to the message */
	contextInfo?: proto.IContextInfo
	/**
	 * Tarjeta de enlace externo (`externalAdReply`) de nivel superior: se
	 * normaliza a `contextInfo.externalAdReply` sin tener que anidarla.
	 * Si también va en `contextInfo`, gana la de `contextInfo`.
	 * `jpegThumbnail` se acepta como alias de `thumbnail`.
	 */
	externalAdReply?: proto.ContextInfo.IExternalAdReplyInfo & { jpegThumbnail?: Uint8Array }
}
type ViewOnce = {
	viewOnce?: boolean
}

type Editable = {
	edit?: WAMessageKey
}
type WithDimensions = {
	width?: number
	height?: number
}

/** una opción de encuesta: solo el nombre, o nombre + foto (hash opcional) */
export type PollOption =
	| string
	| {
			name: string
			/** foto de la opción; se sube y se calcula su hash */
			image?: WAMediaUpload
			/** hash precalculado de la opción (evita subir la imagen) */
			optionHash?: string
	  }

export type PollMessageOptions = {
	name: string
	selectableCount?: number
	values: PollOption[]
	/** 32 byte message secret to encrypt poll selections */
	messageSecret?: Uint8Array
	toAnnouncementGroup?: boolean
	/** 0 = encuesta normal, 1 = quiz (solo en newsletters, requiere correctAnswer) */
	pollType?: number
	/** respuesta correcta del quiz (nombre de la opción) */
	correctAnswer?: string
	/** fecha de cierre (ms desde epoch) */
	endDate?: number
	/** ocultar el nombre del votante */
	hideVoter?: boolean
	/** permitir añadir opciones a la encuesta */
	canAddOption?: boolean
}

/** un sticker dentro de un paquete de stickers */
export type StickerPackSticker = {
	/** imagen del sticker (buffer, stream o URL) */
	data: WAMediaUpload
	/** emojis asociados al sticker */
	emojis?: string[]
	/** etiqueta de accesibilidad */
	accessibilityLabel?: string
}

/** opciones para enviar un paquete de stickers (máx. 60 stickers, exige portada) */
export type StickerPackMessageOptions = {
	/** portada del paquete (imagen) */
	cover: WAMediaUpload
	/** stickers del paquete (1 a 60) */
	stickers: StickerPackSticker[]
	/** nombre del paquete */
	name?: string
	/** autor/editor del paquete */
	publisher?: string
	/** descripción del paquete */
	description?: string
}

export type EventMessageOptions = {
	name: string
	description?: string
	startDate: Date
	endDate?: Date
	location?: WALocationMessage
	call?: 'audio' | 'video'
	isCancelled?: boolean
	isScheduleCall?: boolean
	extraGuestsAllowed?: boolean
	messageSecret?: Uint8Array<ArrayBufferLike>
}

export type AlbumMessageOptions = {
	/** Number of images expected in the album */
	expectedImageCount?: number
	/** Number of videos expected in the album */
	expectedVideoCount?: number
}

type SharePhoneNumber = {
	sharePhoneNumber: boolean
}

type RequestPhoneNumber = {
	requestPhoneNumber: boolean
}

export type AnyMediaMessageContent = (
	| ({
			image: WAMediaUpload
			caption?: string
			jpegThumbnail?: string
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| ({
			video: WAMediaUpload
			caption?: string
			gifPlayback?: boolean
			jpegThumbnail?: string
			/** if set to true, will send as a `video note` */
			ptv?: boolean
			/** duración del video en segundos; si falta se calcula desde el moov MP4/MOV */
			seconds?: number
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| {
			audio: WAMediaUpload
			/** if set to true, will send as a `voice note` */
			ptt?: boolean
			/** optionally tell the duration of the audio */
			seconds?: number
	  }
	| ({
			sticker: WAMediaUpload
			isAnimated?: boolean
	  } & WithDimensions)
	| ({
			document: WAMediaUpload
			mimetype: string
			fileName?: string
			caption?: string
	  } & Contextable)
) & { mimetype?: string } & Editable & {
		/** key of the parent albumMessage to associate this media with */
		albumParentKey?: WAMessageKey
	}

export type ButtonReplyInfo = {
	displayText: string
	id: string
	index: number
}

/** a quick-reply button sent with a native-flow interactive message */
export type ButtonInfo = {
	/** id returned to the bot when the user taps this button */
	id: string
	/** label shown on the button */
	displayText: string
}

/** a row in a single-select list section */
export type ListSectionRow = {
	/** row title shown in the list */
	title: string
	/** optional row description */
	description?: string
	/** id returned to the bot when the user taps this row */
	id: string
}

/** a section in a single-select list */
export type ListSection = {
	/** section title shown in the list */
	title: string
	rows: ListSectionRow[]
}

/** a single-select list sent with a native-flow interactive message */
export type ListInfo = {
	/** title shown in the list header */
	title: string
	/** label of the button that opens the list */
	buttonText: string
	sections: ListSection[]
}

/**
 * Botón de flujo nativo ya resuelto (`{ name, buttonParamsJson }`) o en crudo:
 * - quick-reply: `{ id, displayText }` (o `{ name: 'quick_reply', displayText, id }`)
 * - lista: `{ name: 'single_select', title, sections }` (o solo `{ title, sections }`)
 * - cualquier otro flujo: `{ name, params }` y `params` se serializa tal cual.
 */
export type InteractiveButton = {
	name?: string
	buttonParamsJson?: string
	/** parámetros del botón sin serializar; se convierten a `buttonParamsJson` */
	params?: Record<string, unknown>
	id?: string
	displayText?: string
	text?: string
	/** título del botón/lista en crudo (`single_select`) */
	title?: string
	/** texto del botón que abre la lista (`single_select`) */
	buttonText?: string
	sections?: ListSection[]
	[key: string]: any
}

/**
 * Oferta de tiempo limitado del interactivo (bloque etiqueta/código/
 * vencimiento). Se serializa como `limited_time_offer` dentro de
 * `messageParamsJson`; `expirationTime` acepta segundos o milisegundos
 * epoch y se normaliza a segundos, que es lo que espera el cliente.
 */
export type InteractiveOffer = {
	text?: string
	url?: string
	copyCode?: string
	copy_code?: string
	expirationTime?: number
	expiration_time?: number
	expiration_time_ms?: number
}

/**
 * Mensaje interactivo de flujo nativo, p. ej.
 * `{ interactive: { header: { image: buffer }, body: '…', footer: '…', nativeFlow: { buttons: [] } } }`.
 * El header acepta media en crudo (Buffer, `{ url }` o stream) igual que el
 * resto de mensajes de media, o un `imageMessage`/`videoMessage`/`documentMessage`
 * ya preparado. `buttons` puede ir vacío.
 */
export type InteractiveMessageOptions = {
	header?: {
		title?: string
		subtitle?: string
		image?: WAMediaUpload
		video?: WAMediaUpload
		document?: WAMediaUpload
		mimetype?: string
		fileName?: string
		imageMessage?: proto.Message.IImageMessage
		videoMessage?: proto.Message.IVideoMessage
		documentMessage?: proto.Message.IDocumentMessage
		hasMediaAttachment?: boolean
	}
	body?: string | { text: string }
	footer?: string | { text: string }
	/** oferta de tiempo limitado; atajo de `limited_time_offer` en `messageParamsJson` */
	offer?: InteractiveOffer
	nativeFlow?:
		| {
				buttons?: InteractiveButton[]
				messageParamsJson?: string
				messageVersion?: number
				offer?: InteractiveOffer
		  }
		| InteractiveButton[]
	buttons?: InteractiveButton[]
}

export type GroupInviteInfo = {
	inviteCode: string
	inviteExpiration: number
	text: string
	jid: string
	subject: string
}

export type WASendableProduct = Omit<proto.Message.ProductMessage.IProductSnapshot, 'productImage'> & {
	productImage: WAMediaUpload
}

/** canción: se envía como audio con un `externalAdReply` (portada, título, autor, URL) */
export type SongMessageOptions = {
	/** audio de la canción */
	audio: WAMediaUpload
	/** portada; se incrusta como miniatura del anuncio externo */
	artwork?: WAMediaUpload
	title?: string
	author?: string
	/** URL que se muestra como origen del anuncio */
	url?: string
	/** miniatura grande en el anuncio (por defecto true) */
	largeThumbnail?: boolean
	thumbnailWidth?: number
	/** tipo de medio del anuncio externo (1 = imagen, por defecto) */
	mediaType?: number
	mimetype?: string
	/** si es true, se envía como nota de voz (exige opus) */
	ptt?: boolean
	/** duración del audio en segundos */
	seconds?: number
}

export type AnyRegularMessageContent = (
	| ({
			text: string
			linkPreview?: WAUrlInfo | null
	  } & Mentionable &
			Contextable &
			Editable)
	| AnyMediaMessageContent
	| { event: EventMessageOptions }
	| ({
			poll: PollMessageOptions
	  } & Mentionable &
			Contextable &
			Editable)
	| ({
			album: AlbumMessageOptions
	  } & Contextable &
			Mentionable)
	| ({
			/** paquete de stickers (máx. 60 stickers, exige portada) */
			stickers: StickerPackSticker[]
			cover: WAMediaUpload
			name?: string
			publisher?: string
			description?: string
	  } & Contextable &
			Mentionable)
	| {
			contacts: {
				displayName?: string
				contacts: proto.Message.IContactMessage[]
			}
	  }
	| {
			location: WALocationMessage
	  }
	| { react: proto.Message.IReactionMessage }
	| {
			buttonReply: ButtonReplyInfo
			type: 'template' | 'plain'
	  }
	| ({
			/** text shown above the buttons */
			text: string
			/** optional footer text shown below the buttons */
			footer?: string
			/** quick-reply buttons, at most 3 */
			buttons: ButtonInfo[]
	  } & Mentionable &
			Contextable)
	| ({
			/** text shown above the list button */
			text: string
			/** optional footer text shown below the list button */
			footer?: string
			/** single-select list opened by the button */
			list: ListInfo
	  } & Mentionable &
			Contextable)
	| {
			groupInvite: GroupInviteInfo
	  }
	| {
			listReply: Omit<proto.Message.IListResponseMessage, 'contextInfo'>
	  }
	| {
			pin: WAMessageKey
			type: proto.PinInChat.Type
			/**
			 * 24 hours, 7 days, 30 days
			 */
			time?: 86400 | 604800 | 2592000
	  }
	| {
			product: WASendableProduct
			businessOwnerJid?: string
			body?: string
			footer?: string
			/** portada del producto; si falta, se usa `product.productImage` */
			image?: WAMediaUpload
	  }
	| {
			/** canción: audio con portada y anuncio externo (título/autor/URL) */
			song: SongMessageOptions
	  }
	| ({ interactive: InteractiveMessageOptions } & Mentionable & Contextable)
	| SharePhoneNumber
	| RequestPhoneNumber
	| { protocolMessage: proto.Message.IProtocolMessage }
	| { questionMessage: proto.Message.IFutureProofMessage }
) &
	ViewOnce

export type AnyMessageContent =
	| AnyRegularMessageContent
	| {
			forward: WAMessage
			force?: boolean
	  }
	| {
			/** Delete your message or anyone's message in a group (admin required) */
			delete: WAMessageKey
	  }
	| {
			disappearingMessagesInChat: boolean | number
	  }
	| {
			limitSharing: boolean
	  }

export type GroupMetadataParticipants = Pick<GroupMetadata, 'participants'>

type MinimalRelayOptions = {
	/** override the message ID with a custom provided string */
	messageId?: string
	/** should we use group metadata cache, or fetch afresh from the server; default assumed to be "true" */
	useCachedGroupMetadata?: boolean
}

export type MessageRelayOptions = MinimalRelayOptions & {
	/** only send to a specific participant; used when a message decryption fails for a single user */
	participant?: { jid: string; count: number }
	/** additional attributes to add to the WA binary node */
	additionalAttributes?: { [_: string]: string }
	additionalNodes?: BinaryNode[]
	/** should we use the devices cache, or fetch afresh from the server; default assumed to be "true" */
	useUserDevicesCache?: boolean
	/** jid list of participants for status@broadcast */
	statusJidList?: string[]
}

export type MiscMessageGenerationOptions = MinimalRelayOptions & {
	/** optional, if you want to manually set the timestamp of the message */
	timestamp?: Date
	/** the message you want to quote */
	quoted?: WAMessage
	/** disappearing messages settings */
	ephemeralExpiration?: number | string
	/** timeout for media upload to WA server */
	mediaUploadTimeoutMs?: number
	/** jid list of participants for status@broadcast */
	statusJidList?: string[]
	/** backgroundcolor for status */
	backgroundColor?: string
	/** font type for status */
	font?: number
	/** if it is broadcast */
	broadcast?: boolean
}
export type MessageGenerationOptionsFromContent = MiscMessageGenerationOptions & {
	userJid: string
	/** LID propio, si se conoce: queda como `key.participantAlt` en grupo/status */
	userLid?: string
}

export type WAMediaUploadFunction = (
	encFilePath: string,
	opts: { fileEncSha256B64: string; mediaType: MediaType; timeoutMs?: number }
) => Promise<{ mediaUrl: string; directPath: string; meta_hmac?: string; ts?: number; fbid?: number }>

export type MediaGenerationOptions = {
	logger?: ILogger
	mediaTypeOverride?: MediaType
	upload: WAMediaUploadFunction
	/** cache media so it does not have to be uploaded again */
	mediaCache?: CacheStore

	mediaUploadTimeoutMs?: number

	options?: RequestInit

	backgroundColor?: string

	font?: number
}
export type MessageContentGenerationOptions = MediaGenerationOptions & {
	getUrlInfo?: (text: string) => Promise<WAUrlInfo | undefined>
	getProfilePicUrl?: (jid: string, type: 'image' | 'preview') => Promise<string | undefined>
	getCallLink?: (type: 'audio' | 'video', event?: { startTime: number }) => Promise<string | undefined>
	jid?: string
}
export type MessageGenerationOptions = MessageContentGenerationOptions & MessageGenerationOptionsFromContent

/**
 * Type of message upsert
 * 1. notify => notify the user, this message was just received
 * 2. append => append the message to the chat history, no notification required
 */
export type MessageUpsertType = 'append' | 'notify'

export type MessageUserReceipt = proto.IUserReceipt

export type WAMessageUpdate = { update: Partial<WAMessage>; key: WAMessageKey }

export type WAMessageCursor = { before: WAMessageKey | undefined } | { after: WAMessageKey | undefined }

export type MessageUserReceiptUpdate = { key: WAMessageKey; receipt: MessageUserReceipt }

export type MediaDecryptionKeyInfo = {
	iv: Uint8Array
	cipherKey: Uint8Array
	macKey?: Uint8Array
}

export type MinimalMessage = Pick<WAMessage, 'key' | 'messageTimestamp'>
