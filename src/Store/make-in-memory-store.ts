/**
 * src/Store/make-in-memory-store.ts
 *
 * In-memory store for chats, messages, contacts, group metadata,
 * presences and labels — the classic Baileys 6 store the official
 * Baileys 7.0.0 removed, ported from Elaina (`src/Store/`, v1.4.12),
 * which kept it adapted to the LID era (remoteJidAlt / participantAlt,
 * ON_DEMAND history sync skipped, LID-era group participants).
 *
 * Use it to keep message history in memory (lookup of quoted / original
 * messages, e.g. for `.rvo` and fallbacks) and to persist it to disk
 * with `writeToFile` / `readFromFile`. It only does local I/O on paths
 * the caller passes; it makes no network requests.
 *
 * No new dependency: the ordered collections use the internal
 * ./keyed-db.ts instead of `@adiwajshing/keyed-db`.
 */

import { existsSync, readFileSync, writeFileSync } from 'fs'
import { proto } from '../../WAProto/index.js'
import { DEFAULT_CONNECTION_CONFIG } from '../Defaults'
import type makeWASocket from '../Socket/index'
import type {
	BaileysEventEmitter,
	Chat,
	ConnectionState,
	Contact,
	GroupMetadata,
	GroupParticipant,
	PresenceData,
	WAMessage,
	WAMessageCursor,
	WAMessageKey
} from '../Types'
import type { Label } from '../Types/Label'
import { type LabelAssociation, LabelAssociationType, type MessageLabelAssociation } from '../Types/LabelAssociation'
import { md5, toNumber, updateMessageWithReaction, updateMessageWithReceipt } from '../Utils'
import type { ILogger } from '../Utils/logger'
import { jidDecode, jidNormalizedUser } from '../WABinary'
import { type Comparable, KeyedDB } from './keyed-db'
import { makeOrderedDictionary } from './make-ordered-dictionary'
import { ObjectRepository } from './object-repository'

type WASocket = ReturnType<typeof makeWASocket>

export const waChatKey = (pin: boolean): Comparable<Chat, string> => ({
	key: (c: Chat) =>
		(pin ? (c.pinned ? '1' : '0') : '') +
		(c.archived ? '0' : '1') +
		(c.conversationTimestamp ? c.conversationTimestamp.toString(16).padStart(8, '0') : '') +
		c.id,
	compare: (k1: string, k2: string) => k2.localeCompare(k1)
})

export const waMessageID = (m: WAMessage) => m.key.id || ''

export const waLabelAssociationKey: Comparable<LabelAssociation, string> = {
	key: (la: LabelAssociation) =>
		la.type === LabelAssociationType.Chat ? la.chatId + la.labelId : la.chatId + la.messageId + la.labelId,
	compare: (k1: string, k2: string) => k2.localeCompare(k1)
}

export type BaileysInMemoryStoreConfig = {
	chatKey?: Comparable<Chat, string>
	labelAssociationKey?: Comparable<LabelAssociation, string>
	logger?: ILogger
	socket?: WASocket
}

export type BaileysInMemoryStore = ReturnType<typeof makeInMemoryStore>

type InMemoryStoreJSON = {
	chats: Chat[]
	contacts: { [id: string]: Contact }
	messages: { [id: string]: WAMessage[] }
	labels?: { [labelId: string]: Label } | Label[]
	labelAssociations?: LabelAssociation[]
}

const makeMessagesDictionary = () => makeOrderedDictionary(waMessageID)

/** Sets `admin` on the group participants matching the given list, by id or phone number. */
const setParticipantsAdmin = (existing: GroupParticipant[], updated: GroupParticipant[], admin: 'admin' | null) => {
	for (const participant of existing) {
		for (const participantData of updated) {
			if (
				participantData.id === participant.id ||
				(participantData.phoneNumber && participantData.phoneNumber === participant.phoneNumber)
			) {
				participant.admin = admin
			}
		}
	}
}

export const makeInMemoryStore = (config: BaileysInMemoryStoreConfig = {}) => {
	const socket = config.socket

	const chatKey = config.chatKey || waChatKey(true)

	const labelAssociationKey = config.labelAssociationKey || waLabelAssociationKey

	const logger = config.logger || DEFAULT_CONNECTION_CONFIG.logger.child({ stream: 'in-mem-store' })

	const chats = new KeyedDB<Chat, string>(chatKey, c => c.id || '')

	const messages: { [_: string]: ReturnType<typeof makeMessagesDictionary> } = {}

	const contacts: { [_: string]: Contact } = {}

	const groupMetadata: { [_: string]: GroupMetadata } = {}

	const presences: { [id: string]: { [participant: string]: PresenceData } } = {}

	const state: ConnectionState = { connection: 'close' }

	const labels = new ObjectRepository<Label>()

	const labelAssociations = new KeyedDB<LabelAssociation, string>(labelAssociationKey, labelAssociationKey.key)

	const assertMessageList = (jid: string) => {
		if (!messages[jid]) {
			messages[jid] = makeMessagesDictionary()
		}

		return messages[jid]!
	}

	// Placeholder-resend (PDO) responses arrive under a new message id
	// (3EB0…) while callers still hold the original placeholder id. Keep a
	// bounded bidirectional alias map so lookups by either id resolve.
	const PDO_ALIAS_LIMIT = 1000
	const pdoAliases = new Map<string, string>()

	const registerPdoAlias = (originalId: string, resendId: string) => {
		if (!originalId || !resendId || originalId === resendId) {
			return
		}

		pdoAliases.set(originalId, resendId)
		pdoAliases.set(resendId, originalId)

		while (pdoAliases.size > PDO_ALIAS_LIMIT * 2) {
			const oldest = pdoAliases.keys().next().value as string
			pdoAliases.delete(oldest)
		}
	}

	// Learn aliases from stub parameters: when WhatsApp/the phone reports
	// the resend id (3EB0…) alongside the original message, correlate them.
	const learnPdoAlias = (id: string | null | undefined, stubParameters: (string | null | undefined)[] | undefined) => {
		if (!id || !stubParameters) {
			return
		}

		for (const param of stubParameters) {
			if (param && param !== id && param.startsWith('3EB0')) {
				registerPdoAlias(id, param)
			}
		}
	}

	const contactsUpsert = (newContacts: Contact[]) => {
		const oldContacts = new Set(Object.keys(contacts))

		for (const contact of newContacts) {
			oldContacts.delete(contact.id)
			contacts[contact.id] = Object.assign(contacts[contact.id] || {}, contact)
		}

		return oldContacts
	}

	const labelsUpsert = (newLabels: Label[]) => {
		for (const label of newLabels) {
			labels.upsertById(label.id, label)
		}
	}

	/**
	 * binds to a BaileysEventEmitter.
	 *
	 * It listens to all events and constructs a state that you can query accurate data from.
	 *
	 * Eg. can use the store to fetch chats, contacts, messages etc.
	 *
	 * @param ev typically the event emitter from the socket connection
	 */
	const bind = (ev: BaileysEventEmitter) => {
		ev.on('connection.update', update => {
			Object.assign(state, update)
		})

		ev.on(
			'messaging-history.set',
			({ chats: newChats, contacts: newContacts, messages: newMessages, isLatest, syncType }) => {
				if (syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) {
					return
				}

				if (isLatest) {
					chats.clear()

					for (const id in messages) {
						delete messages[id]
					}
				}

				const chatsAdded = chats.insertIfAbsent(...newChats).length

				logger.debug({ chatsAdded }, 'synced chats')

				const oldContacts = contactsUpsert(newContacts)

				if (isLatest) {
					for (const jid of oldContacts) {
						delete contacts[jid]
					}
				}

				logger.debug({ deletedContacts: isLatest ? oldContacts.size : 0, newContacts }, 'synced contacts')

				for (const msg of newMessages) {
					const jid = msg.key.remoteJidAlt || msg.key.remoteJid!

					const list = assertMessageList(jid)

					list.upsert(msg, 'prepend')
					learnPdoAlias(msg.key.id, msg.messageStubParameters)
				}

				logger.debug({ messages: newMessages.length }, 'synced messages')
			}
		)

		ev.on('contacts.upsert', contacts => {
			contactsUpsert(contacts)
		})

		ev.on('contacts.update', async updates => {
			for (const update of updates) {
				let contact: Contact | undefined

				if (update.id && contacts[update.id]) {
					contact = contacts[update.id]
				} else {
					// the update id may be a hash of the contact, not the contact id
					// itself (WhatsApp notifies picture changes this way for
					// unsaved contacts): match it against the known contacts
					const contactHashes = await Promise.all(
						Object.keys(contacts).map(async (contactId): Promise<[string, string]> => {
							const user = jidDecode(contactId)?.user || ''

							return [
								contactId,
								Buffer.from(await md5(Buffer.from(user + 'WA_ADD_NOTIF', 'utf8')))
									.toString('base64')
									.slice(0, 3)
							]
						})
					)

					contact = contacts[contactHashes.find(([, hash]) => hash === update.id)?.[0] || '']
				}

				if (contact) {
					if (update.imgUrl === 'changed') {
						contact.imgUrl = socket ? await socket?.profilePictureUrl(contact.id) : undefined
					} else if (update.imgUrl === 'removed') {
						delete contact.imgUrl
					}
				} else {
					return logger.debug({ update }, 'got update for non-existant contact')
				}

				Object.assign(contacts[contact.id]!, contact)
			}
		})

		ev.on('chats.upsert', newChats => {
			chats.upsert(...newChats)
		})

		ev.on('chats.update', updates => {
			for (let update of updates) {
				const result = chats.update(update.id!, chat => {
					if (update.unreadCount! > 0) {
						update = { ...update }
						update.unreadCount = (chat.unreadCount || 0) + update.unreadCount!
					}

					Object.assign(chat, update)
				})

				if (!result) {
					logger.debug({ update }, 'got update for non-existant chat')
				}
			}
		})

		ev.on('labels.edit', (label: Label) => {
			if (label.deleted) {
				return labels.deleteById(label.id)
			}

			// WhatsApp can store only up to 20 labels
			if (labels.count() < 20) {
				return labels.upsertById(label.id, label)
			}

			logger.error('Labels count exceed')
		})

		ev.on('labels.association', ({ type, association }) => {
			switch (type) {
				case 'add':
					labelAssociations.upsert(association)
					break
				case 'remove':
					labelAssociations.delete(association)
					break
				default:
					console.error(`unknown operation type [${type}]`)
			}
		})

		ev.on('presence.update', ({ id, presences: update }) => {
			const existing = presences[id] || {}

			presences[id] = existing

			Object.assign(existing, update)
		})

		ev.on('chats.delete', deletions => {
			for (const item of deletions) {
				if (chats.get(item)) {
					chats.deleteById(item)
				}
			}
		})

		ev.on('messages.upsert', ({ messages: newMessages, type }) => {
			switch (type) {
				case 'append':
				case 'notify':
					for (const msg of newMessages) {
						const jid = jidNormalizedUser(msg.key.remoteJidAlt || msg.key.remoteJid!)

						const list = assertMessageList(jid)

						list.upsert(msg, 'append')
						learnPdoAlias(msg.key.id, msg.messageStubParameters)

						if (type === 'notify' && !chats.get(jid)) {
							ev.emit('chats.upsert', [
								{
									id: jid,
									conversationTimestamp: toNumber(msg.messageTimestamp),
									unreadCount: 1
								}
							])
						}
					}

					break
			}
		})

		ev.on('messages.update', updates => {
			for (const { update, key } of updates) {
				learnPdoAlias(key.id, update?.messageStubParameters)

				const list = assertMessageList(jidNormalizedUser(key.remoteJid!))

				if (update?.status) {
					const listStatus = list.get(key.id!)?.status

					if (listStatus && update?.status <= listStatus) {
						logger.debug({ update, storedStatus: listStatus }, 'status stored newer then update')
						delete update.status
						logger.debug({ update }, 'new update object')
					}
				}

				const result = list.updateAssign(key.id!, update)

				if (!result) {
					logger.debug({ update }, 'got update for non-existent message')
				}
			}
		})

		ev.on('messages.delete', item => {
			if ('all' in item) {
				const list = messages[item.jid]

				list?.clear()
			} else {
				const firstKey = item.keys[0]

				const jid = firstKey?.remoteJidAlt || firstKey?.remoteJid

				const list = jid ? messages[jid] : undefined

				if (list) {
					const idSet = new Set(item.keys.map(k => k.id))

					list.filter(m => !idSet.has(m.key.id))
				}
			}
		})

		ev.on('groups.update', updates => {
			for (const update of updates) {
				const id = update.id!

				const metadata = groupMetadata[id]

				if (metadata) {
					Object.assign(metadata, update)
				} else {
					logger.debug({ update }, 'got update for non-existant group metadata')
				}
			}
		})

		ev.on('group-participants.update', ({ id, participants, action }) => {
			const metadata = groupMetadata[id]

			if (metadata) {
				switch (action) {
					case 'add':
						metadata.participants.push(
							...participants.map(participant => ({
								id: participant.id,
								phoneNumber: participant.phoneNumber,
								admin: participant.admin
							}))
						)
						break
					case 'demote':
					case 'promote':
						setParticipantsAdmin(metadata.participants, participants, action === 'promote' ? 'admin' : null)

						break
					case 'remove': {
						const removeSet = new Set<string>()

						for (const p of participants) {
							if (p.id) {
								removeSet.add(p.id)
							}

							if (p.phoneNumber) {
								removeSet.add(p.phoneNumber)
							}
						}

						metadata.participants = metadata.participants.filter(
							p => !removeSet.has(p.id) && !(p.phoneNumber && removeSet.has(p.phoneNumber))
						)
						break
					}
				}
			}
		})

		ev.on('message-receipt.update', updates => {
			for (const { key, receipt } of updates) {
				const obj = messages[key.remoteJidAlt || key.remoteJid!]

				const msg = obj?.get(key.id!)

				if (msg) {
					updateMessageWithReceipt(msg, receipt)
				}
			}
		})

		ev.on('messages.reaction', reactions => {
			for (const { key, reaction } of reactions) {
				const obj = messages[key.remoteJidAlt || key.remoteJid!]

				const msg = obj?.get(key.id!)

				if (msg) {
					updateMessageWithReaction(msg, reaction)
				}
			}
		})
	}

	const toJSON = () => ({
		chats,
		contacts,
		messages,
		labels,
		labelAssociations
	})

	const fromJSON = (json: InMemoryStoreJSON) => {
		chats.upsert(...json.chats)

		labelAssociations.upsert(...(json.labelAssociations || []))

		contactsUpsert(Object.values(json.contacts))

		labelsUpsert(Object.values(json.labels || {}))

		for (const jid in json.messages) {
			const list = assertMessageList(jid)

			for (const msg of json.messages[jid]!) {
				list.upsert(proto.WebMessageInfo.fromObject(msg) as unknown as WAMessage, 'append')
			}
		}
	}

	return {
		chats,

		contacts,

		messages,

		groupMetadata,

		state,

		presences,

		labels,

		labelAssociations,

		bind,

		/** loads messages from the store, if not found -- uses the legacy connection */
		loadMessages: async (jid: string, count: number, cursor?: WAMessageCursor) => {
			const list = assertMessageList(jid)

			const mode = !cursor || 'before' in cursor ? 'before' : 'after'

			const cursorKey = !!cursor ? ('before' in cursor ? cursor.before : cursor.after) : undefined

			const cursorValue = cursorKey ? list.get(cursorKey.id!) : undefined

			let messages: WAMessage[]

			if (list && mode === 'before' && (!cursorKey || cursorValue)) {
				if (cursorValue) {
					const msgIdx = list.array.findIndex(m => m.key.id === cursorKey?.id)

					messages = list.array.slice(0, msgIdx)
				} else {
					messages = list.array
				}

				const diff = count - messages.length

				if (diff < 0) {
					messages = messages.slice(-count) // get the last X messages
				}
			} else {
				messages = []
			}

			return messages
		},

		/**
		 * Get all available labels for profile
		 *
		 * Keep in mind that the list is formed from predefined tags and tags
		 * that were "caught" during their editing.
		 */
		getLabels: () => {
			return labels
		},

		/**
		 * Get labels for chat
		 *
		 * @returns Label IDs
		 **/
		getChatLabels: (chatId: string) => {
			return labelAssociations.filter(la => la.chatId === chatId).all()
		},

		/**
		 * Get labels for message
		 *
		 * @returns Label IDs
		 **/
		getMessageLabels: (messageId: string) => {
			const associations = labelAssociations
				.filter(
					(la): la is MessageLabelAssociation => la.type === LabelAssociationType.Message && la.messageId === messageId
				)
				.all()

			return associations.map(({ labelId }) => labelId)
		},

		loadMessage: async (jid: string, id: string) => {
			const direct = messages[jid]?.get(id)
			if (direct) {
				return direct
			}

			const alias = pdoAliases.get(id)
			return alias ? messages[jid]?.get(alias) : undefined
		},

		/**
		 * Finds a message by id across all chats, resolving PDO aliases
		 * (original placeholder id ↔ resend id) in both directions.
		 */
		loadMessageById: async (id: string) => {
			for (const jid in messages) {
				const found = messages[jid]?.get(id)
				if (found) {
					return found
				}
			}

			const alias = pdoAliases.get(id)
			if (alias) {
				for (const jid in messages) {
					const found = messages[jid]?.get(alias)
					if (found) {
						return found
					}
				}
			}

			return undefined
		},

		/** Correlates an original placeholder id with its PDO resend id. */
		registerPdoAlias,

		mostRecentMessage: async (jid: string) => {
			const message: WAMessage | undefined = messages[jid]?.array.slice(-1)[0]

			return message
		},

		fetchImageUrl: async (jid: string, sock: WASocket | undefined) => {
			const contact = contacts[jid]

			if (!contact) {
				return sock?.profilePictureUrl(jid)
			}

			if (typeof contact.imgUrl === 'undefined') {
				contact.imgUrl = await sock?.profilePictureUrl(jid)
			}

			return contact.imgUrl
		},

		fetchGroupMetadata: async (jid: string, sock: WASocket | undefined) => {
			if (!groupMetadata[jid]) {
				const metadata = await sock?.groupMetadata(jid)

				if (metadata) {
					groupMetadata[jid] = metadata
				}
			}

			return groupMetadata[jid]
		},

		fetchMessageReceipts: async ({ remoteJid, id }: WAMessageKey) => {
			const list = messages[remoteJid!]

			const msg = list?.get(id!)

			return msg?.userReceipt
		},

		toJSON,

		fromJSON,

		writeToFile: (path: string) => {
			writeFileSync(path, JSON.stringify(toJSON()))
		},

		readFromFile: (path: string) => {
			if (existsSync(path)) {
				logger.debug({ path }, 'reading from file')

				const jsonStr = readFileSync(path, { encoding: 'utf-8' })

				const json = JSON.parse(jsonStr)

				fromJSON(json)
			}
		}
	}
}
