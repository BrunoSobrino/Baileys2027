import { LRUCache } from 'lru-cache'
import type { SignalKeyStoreWithTransaction, UsernameMapping } from '../Types'
import type { ILogger } from '../Utils/logger'
import { stripUsernamePrefix, validateUsername } from '../Utils/username'
import { isHostedLidUser, isLidUser, jidDecode } from '../WABinary'

const MAX_USERNAME_MAPPING_ENTRIES = 20_000
const MAX_USERNAME_MAPPING_BATCH = 1_000
const USERNAME_MAPPING_TTL = 3 * 24 * 60 * 60 * 1000

type NormalizedMapping = {
	lid: string
	lidKey: string
	username: string
	usernameKey: string
}

const normalizeUsername = (value: unknown): string | null => {
	if (typeof value !== 'string') {
		return null
	}

	const username = stripUsernamePrefix(value).trim()
	return username && validateUsername(username).isValid ? username : null
}

const normalizeLid = (value: unknown): { lid: string; lidKey: string } | null => {
	if (typeof value !== 'string' || (!isLidUser(value) && !isHostedLidUser(value))) {
		return null
	}

	const decoded = jidDecode(value)
	if (!decoded?.user || (decoded.server !== 'lid' && decoded.server !== 'hosted.lid')) {
		return null
	}

	return {
		lid: `${decoded.user}@${decoded.server}`,
		lidKey: `lid:${decoded.server}:${decoded.user}`
	}
}

export class UsernameMappingStore {
	private readonly mappingCache = new LRUCache<string, string>({
		max: MAX_USERNAME_MAPPING_ENTRIES,
		ttl: USERNAME_MAPPING_TTL,
		ttlAutopurge: true,
		updateAgeOnGet: true
	})
	private readonly keys: SignalKeyStoreWithTransaction
	private readonly logger: ILogger

	constructor(keys: SignalKeyStoreWithTransaction, logger: ILogger) {
		this.keys = keys
		this.logger = logger
	}

	async storeUsernameMappings(pairs: UsernameMapping[]): Promise<void> {
		if (!Array.isArray(pairs) || pairs.length === 0) {
			return
		}

		const normalized = new Map<string, NormalizedMapping>()
		for (const pair of pairs.slice(0, MAX_USERNAME_MAPPING_BATCH)) {
			const lid = normalizeLid(pair?.lid)
			const username = normalizeUsername(pair?.username)
			if (!lid || !username) {
				continue
			}

			normalized.set(lid.lidKey, {
				...lid,
				username,
				usernameKey: `username:${username.toLowerCase()}`
			})
		}

		if (normalized.size === 0) {
			return
		}

		await this.keys.transaction(async () => {
			const lookupKeys = [
				...new Set([...normalized.values()].flatMap(({ lidKey, usernameKey }) => [lidKey, usernameKey]))
			]
			const stored = await this.readStored(lookupKeys)
			const getValue = (key: string) => this.mappingCache.get(key) ?? stored[key]
			const updates: { [key: string]: string | null } = {}

			for (const mapping of normalized.values()) {
				const existingUsername = getValue(mapping.lidKey)
				const existingLid = getValue(mapping.usernameKey)

				if (
					typeof existingUsername === 'string' &&
					existingUsername.toLowerCase() !== mapping.username.toLowerCase() &&
					getValue(`username:${existingUsername.toLowerCase()}`) === mapping.lid
				) {
					updates[`username:${existingUsername.toLowerCase()}`] = null
				}

				if (typeof existingLid === 'string' && existingLid !== mapping.lid) {
					const previous = normalizeLid(existingLid)
					if (previous && getValue(previous.lidKey)?.toLowerCase() === mapping.username.toLowerCase()) {
						updates[previous.lidKey] = null
					}
				}

				if (existingUsername !== mapping.username || existingLid !== mapping.lid) {
					updates[mapping.lidKey] = mapping.username
					updates[mapping.usernameKey] = mapping.lid
				}
			}

			if (Object.keys(updates).length === 0) {
				return
			}

			await this.keys.set({ 'username-mapping': updates })
			for (const [key, value] of Object.entries(updates)) {
				if (value === null) {
					this.mappingCache.delete(key)
				} else {
					this.mappingCache.set(key, value)
				}
			}

			this.logger.trace({ count: normalized.size }, 'stored username mappings')
		}, 'username-mapping')
	}

	async getLIDsForUsernames(usernames: string[]): Promise<UsernameMapping[] | null> {
		if (!Array.isArray(usernames) || usernames.length === 0) {
			return null
		}

		const requested = new Map<string, string>()
		for (const value of usernames.slice(0, MAX_USERNAME_MAPPING_BATCH)) {
			const username = normalizeUsername(value)
			if (username && !requested.has(username.toLowerCase())) {
				requested.set(username.toLowerCase(), username)
			}
		}

		if (requested.size === 0) {
			return null
		}

		const lookupKeys = [...requested.keys()].map(username => `username:${username}`)
		const stored = await this.readStored(lookupKeys)
		const results: UsernameMapping[] = []
		for (const [lowerUsername, username] of requested) {
			const key = `username:${lowerUsername}`
			const lid = normalizeLid(this.mappingCache.get(key) ?? stored[key])?.lid
			if (!lid) {
				continue
			}

			this.mappingCache.set(key, lid)
			this.mappingCache.set(normalizeLid(lid)!.lidKey, username)
			results.push({ lid, username })
		}

		return results.length > 0 ? results : null
	}

	async getLIDForUsername(username: string): Promise<string | null> {
		return (await this.getLIDsForUsernames([username]))?.[0]?.lid || null
	}

	async getUsernamesForLIDs(lids: string[]): Promise<UsernameMapping[] | null> {
		if (!Array.isArray(lids) || lids.length === 0) {
			return null
		}

		const requested = new Map<string, string>()
		for (const value of lids.slice(0, MAX_USERNAME_MAPPING_BATCH)) {
			const normalized = normalizeLid(value)
			if (normalized && !requested.has(normalized.lidKey)) {
				requested.set(normalized.lidKey, normalized.lid)
			}
		}

		if (requested.size === 0) {
			return null
		}

		const stored = await this.readStored([...requested.keys()])
		const results: UsernameMapping[] = []
		for (const [lidKey, lid] of requested) {
			const username = normalizeUsername(this.mappingCache.get(lidKey) ?? stored[lidKey])
			if (!username) {
				continue
			}

			this.mappingCache.set(lidKey, username)
			this.mappingCache.set(`username:${username.toLowerCase()}`, lid)
			results.push({ lid, username })
		}

		return results.length > 0 ? results : null
	}

	async getUsernameForLID(lid: string): Promise<string | null> {
		return (await this.getUsernamesForLIDs([lid]))?.[0]?.username || null
	}

	async removeUsernameMappings(lids: string[]): Promise<void> {
		if (!Array.isArray(lids) || lids.length === 0) {
			return
		}

		const requested = new Map<string, string>()
		for (const value of lids.slice(0, MAX_USERNAME_MAPPING_BATCH)) {
			const normalized = normalizeLid(value)
			if (normalized) {
				requested.set(normalized.lidKey, normalized.lid)
			}
		}

		if (requested.size === 0) {
			return
		}

		await this.keys.transaction(async () => {
			const stored = await this.readStored([...requested.keys()])
			const updates: { [key: string]: null } = {}
			for (const [lidKey, lid] of requested) {
				const username = normalizeUsername(this.mappingCache.get(lidKey) ?? stored[lidKey])
				updates[lidKey] = null
				if (username) {
					const usernameKey = `username:${username.toLowerCase()}`
					const reverseStored = await this.readStored([usernameKey])
					if ((this.mappingCache.get(usernameKey) ?? reverseStored[usernameKey]) === lid) {
						updates[usernameKey] = null
					}
				}
			}

			await this.keys.set({ 'username-mapping': updates })
			for (const key of Object.keys(updates)) {
				this.mappingCache.delete(key)
			}
		}, 'username-mapping')
	}

	close(): void {
		this.mappingCache.clear()
	}

	private async readStored(keys: string[]): Promise<{ [key: string]: string }> {
		const cacheMisses = keys.filter(key => this.mappingCache.get(key) === undefined)
		if (cacheMisses.length === 0) {
			return {}
		}

		return (await this.keys.get('username-mapping', cacheMisses)) || {}
	}
}
