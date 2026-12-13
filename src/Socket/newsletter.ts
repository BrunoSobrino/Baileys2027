import { Boom } from '@hapi/boom'
import type { NewsletterCreateResponse, SocketConfig, WAMediaUpload } from '../Types'
import type {
	NewsletterAdminProfileSettingResult,
	NewsletterMetadata,
	NewsletterMetadataInput,
	NewsletterMetadataOptions,
	NewsletterMetadataType,
	NewsletterUpdate,
	NewsletterViewRole
} from '../Types'
import { QueryIds, XWAPaths } from '../Types'
import { generateProfilePicture } from '../Utils/messages-media'
import { getBinaryNodeChild } from '../WABinary'
import { makeGroupsSocket } from './groups'
import { executeWMexQuery as genericExecuteWMexQuery } from './mex'

const NEWSLETTER_METADATA_TYPES: ReadonlySet<string> = new Set(['JID', 'INVITE'])
const NEWSLETTER_VIEW_ROLES: ReadonlySet<string> = new Set(['GUEST', 'ADMIN', 'OWNER', 'SUBSCRIBER'])

/**
 * Normalizes a newsletter metadata lookup to the MEX input shape: the type is
 * always sent as `JID`/`INVITE` and `view_role` is always present (default
 * `GUEST`), validated against the roles WhatsApp accepts.
 */
export const toNewsletterMetadataInput = (type: string, key: string, viewRole?: string): NewsletterMetadataInput => {
	const inputType = String(type).toUpperCase()
	if (!NEWSLETTER_METADATA_TYPES.has(inputType)) {
		throw new Boom('newsletter metadata type must be jid or invite', { statusCode: 400, data: { type } })
	}

	const role = String(viewRole ?? 'GUEST').toUpperCase()
	if (!NEWSLETTER_VIEW_ROLES.has(role)) {
		throw new Boom(`newsletter view role must be one of ${[...NEWSLETTER_VIEW_ROLES].join(', ')}`, {
			statusCode: 400,
			data: { viewRole }
		})
	}

	return { key, type: inputType as NewsletterMetadataType, view_role: role as NewsletterViewRole }
}

export const toNewsletterAdminProfileSettingInput = (jid: string, enabled: boolean) => {
	if (typeof jid !== 'string' || !jid.endsWith('@newsletter')) {
		throw new Boom(`${JSON.stringify(jid)} is not a newsletter jid`, { statusCode: 400, data: { jid } })
	}

	if (typeof enabled !== 'boolean') {
		throw new Boom('newsletter admin profile setting must be a boolean', { statusCode: 400, data: { enabled } })
	}

	return {
		newsletter_id: jid,
		updates: {
			settings: {
				admin_profiles_enabled: enabled
			}
		}
	}
}

const parseNewsletterCreateResponse = (response: NewsletterCreateResponse): NewsletterMetadata => {
	const { id, thread_metadata: thread, viewer_metadata: viewer } = response
	return {
		id: id,
		owner: undefined,
		name: thread.name.text,
		creation_time: parseInt(thread.creation_time, 10),
		description: thread.description.text,
		invite: thread.invite,
		subscribers: parseInt(thread.subscribers_count, 10),
		verification: thread.verification,
		picture: {
			id: thread.picture.id,
			directPath: thread.picture.direct_path
		},
		mute_state: viewer.mute
	}
}

const parseNewsletterMetadata = (result: unknown): NewsletterMetadata | null => {
	if (typeof result !== 'object' || result === null) {
		return null
	}

	if ('id' in result && typeof result.id === 'string') {
		return result as NewsletterMetadata
	}

	if ('result' in result && typeof result.result === 'object' && result.result !== null && 'id' in result.result) {
		return result.result as NewsletterMetadata
	}

	return null
}

export const makeNewsletterSocket = (config: SocketConfig) => {
	const sock = makeGroupsSocket(config)
	const { query, generateMessageTag } = sock

	const executeWMexQuery = <T>(variables: Record<string, unknown>, queryId: string, dataPath: string): Promise<T> => {
		return genericExecuteWMexQuery<T>(variables, queryId, dataPath, query, generateMessageTag)
	}

	const newsletterUpdate = async (jid: string, updates: NewsletterUpdate) => {
		const variables = {
			newsletter_id: jid,
			updates: {
				settings: null,
				...updates
			}
		}
		return executeWMexQuery(variables, QueryIds.UPDATE_METADATA, XWAPaths.xwa2_newsletter_update)
	}

	return {
		...sock,
		newsletterCreate: async (name: string, description?: string): Promise<NewsletterMetadata> => {
			const variables = {
				input: {
					name,
					description: description ?? null
				}
			}
			const rawResponse = await executeWMexQuery<NewsletterCreateResponse>(
				variables,
				QueryIds.CREATE,
				XWAPaths.xwa2_newsletter_create
			)
			return parseNewsletterCreateResponse(rawResponse)
		},

		newsletterUpdate,

		newsletterSubscribers: async (jid: string) => {
			return executeWMexQuery<{ subscribers: number }>(
				{ newsletter_id: jid },
				QueryIds.SUBSCRIBERS,
				XWAPaths.xwa2_newsletter_subscribers
			)
		},

		newsletterMetadata: async (
			type: 'invite' | 'jid' | NewsletterMetadataType,
			key: string,
			options: NewsletterMetadataOptions = {}
		) => {
			const variables: Record<string, unknown> = {
				fetch_creation_time: options.fetchCreationTime ?? true,
				fetch_full_image: options.fetchFullImage ?? true,
				fetch_viewer_metadata: options.fetchViewerMetadata ?? true,
				input: toNewsletterMetadataInput(type, key, options.viewRole)
			}
			// Only sent when requested, so existing calls keep their previous wire shape apart from view_role
			if (options.fetchPinnedMessages !== undefined) {
				variables.fetch_pinned_messages = options.fetchPinnedMessages
			}

			if (options.fetchStatusMetadata !== undefined) {
				variables.fetch_status_metadata = options.fetchStatusMetadata
			}

			if (options.fetchWamoSub !== undefined) {
				variables.fetch_wamo_sub = options.fetchWamoSub
			}

			const result = await executeWMexQuery<unknown>(variables, QueryIds.METADATA, XWAPaths.xwa2_newsletter_metadata)
			return parseNewsletterMetadata(result)
		},

		newsletterFollow: (jid: string) => {
			return executeWMexQuery({ newsletter_id: jid }, QueryIds.FOLLOW, XWAPaths.xwa2_newsletter_join_v2)
		},

		newsletterUnfollow: (jid: string) => {
			return executeWMexQuery({ newsletter_id: jid }, QueryIds.UNFOLLOW, XWAPaths.xwa2_newsletter_leave_v2)
		},

		newsletterMute: (jid: string) => {
			return executeWMexQuery({ newsletter_id: jid }, QueryIds.MUTE, XWAPaths.xwa2_newsletter_mute_v2)
		},

		newsletterUnmute: (jid: string) => {
			return executeWMexQuery({ newsletter_id: jid }, QueryIds.UNMUTE, XWAPaths.xwa2_newsletter_unmute_v2)
		},

		newsletterUpdateName: async (jid: string, name: string) => {
			return await newsletterUpdate(jid, { name })
		},

		newsletterUpdateAdminProfileSetting: async (
			jid: string,
			enabled: boolean
		): Promise<NewsletterAdminProfileSettingResult> => {
			// Dedicated settings mutation: only `settings.admin_profiles_enabled` is sent,
			// through its own MEX document, nothing else.
			const response = await executeWMexQuery<{ id?: string; state?: { type?: string } }>(
				toNewsletterAdminProfileSettingInput(jid, enabled),
				QueryIds.UPDATE_ADMIN_PROFILE_SETTING,
				XWAPaths.xwa2_newsletter_update
			)
			return {
				id: response?.id ?? jid,
				state: response?.state?.type
			}
		},

		newsletterUpdateDescription: async (jid: string, description: string) => {
			return await newsletterUpdate(jid, { description })
		},

		newsletterUpdatePicture: async (jid: string, content: WAMediaUpload) => {
			const { img } = await generateProfilePicture(content)
			return await newsletterUpdate(jid, { picture: img.toString('base64') })
		},

		newsletterRemovePicture: async (jid: string) => {
			return await newsletterUpdate(jid, { picture: '' })
		},

		newsletterReactMessage: async (jid: string, serverId: string, reaction?: string) => {
			await query({
				tag: 'message',
				attrs: {
					to: jid,
					...(reaction ? {} : { edit: '7' }),
					type: 'reaction',
					server_id: serverId,
					id: generateMessageTag()
				},
				content: [
					{
						tag: 'reaction',
						attrs: reaction ? { code: reaction } : {}
					}
				]
			})
		},

		newsletterFetchMessages: async (jid: string, count: number, since: number, after: number) => {
			const messageUpdateAttrs: { count: string; since?: string; after?: string } = {
				count: count.toString()
			}
			if (typeof since === 'number') {
				messageUpdateAttrs.since = since.toString()
			}

			if (after) {
				messageUpdateAttrs.after = after.toString()
			}

			const result = await query({
				tag: 'iq',
				attrs: {
					id: generateMessageTag(),
					type: 'get',
					xmlns: 'newsletter',
					to: jid
				},
				content: [
					{
						tag: 'message_updates',
						attrs: messageUpdateAttrs
					}
				]
			})
			return result
		},

		subscribeNewsletterUpdates: async (jid: string): Promise<{ duration: string } | null> => {
			const result = await query({
				tag: 'iq',
				attrs: {
					id: generateMessageTag(),
					type: 'set',
					xmlns: 'newsletter',
					to: jid
				},
				content: [{ tag: 'live_updates', attrs: {}, content: [] }]
			})
			const liveUpdatesNode = getBinaryNodeChild(result, 'live_updates')
			const duration = liveUpdatesNode?.attrs?.duration
			return duration ? { duration: duration } : null
		},

		newsletterAdminCount: async (jid: string): Promise<number> => {
			const response = await executeWMexQuery<{ admin_count: number }>(
				{ newsletter_id: jid },
				QueryIds.ADMIN_COUNT,
				XWAPaths.xwa2_newsletter_admin_count
			)
			return response.admin_count
		},

		newsletterChangeOwner: async (jid: string, newOwnerJid: string) => {
			await executeWMexQuery(
				{ newsletter_id: jid, user_id: newOwnerJid },
				QueryIds.CHANGE_OWNER,
				XWAPaths.xwa2_newsletter_change_owner
			)
		},

		newsletterDemote: async (jid: string, userJid: string) => {
			await executeWMexQuery({ newsletter_id: jid, user_id: userJid }, QueryIds.DEMOTE, XWAPaths.xwa2_newsletter_demote)
		},

		newsletterDelete: async (jid: string) => {
			await executeWMexQuery({ newsletter_id: jid }, QueryIds.DELETE, XWAPaths.xwa2_newsletter_delete_v2)
		}
	}
}

export type NewsletterSocket = ReturnType<typeof makeNewsletterSocket>
