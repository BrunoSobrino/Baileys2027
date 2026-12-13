import { Boom } from '@hapi/boom'
import { executeWMexQuery } from '../../Socket/mex'
import { toNewsletterAdminProfileSettingInput, toNewsletterMetadataInput } from '../../Socket/newsletter'
import { QueryIds, XWAPaths } from '../../Types'
import type { BinaryNode } from '../../WABinary'

describe('toNewsletterMetadataInput', () => {
	it('normalizes type to JID and always sends view_role, defaulting to GUEST', () => {
		expect(toNewsletterMetadataInput('jid', 'abc@newsletter')).toEqual({
			key: 'abc@newsletter',
			type: 'JID',
			view_role: 'GUEST'
		})
	})

	it('normalizes invite type and a lowercase view role', () => {
		expect(toNewsletterMetadataInput('invite', 'invite-code', 'admin')).toEqual({
			key: 'invite-code',
			type: 'INVITE',
			view_role: 'ADMIN'
		})
		expect(toNewsletterMetadataInput('INVITE', 'invite-code', 'OWNER').view_role).toBe('OWNER')
		expect(toNewsletterMetadataInput('JID', 'abc@newsletter', 'subscriber').view_role).toBe('SUBSCRIBER')
	})

	it('rejects an unknown metadata type with Boom 400', () => {
		const captured = captureThrow(() => toNewsletterMetadataInput('group', 'abc@g.us'))
		expect(captured).toBeInstanceOf(Boom)
		expect((captured as Boom).output.statusCode).toBe(400)
	})

	it('rejects an unknown view role with Boom 400', () => {
		const captured = captureThrow(() => toNewsletterMetadataInput('jid', 'abc@newsletter', 'superadmin'))
		expect(captured).toBeInstanceOf(Boom)
		expect((captured as Boom).output.statusCode).toBe(400)
	})
})

describe('toNewsletterAdminProfileSettingInput', () => {
	it('builds the dedicated settings mutation variables', () => {
		expect(toNewsletterAdminProfileSettingInput('abc@newsletter', true)).toEqual({
			newsletter_id: 'abc@newsletter',
			updates: { settings: { admin_profiles_enabled: true } }
		})
		expect(toNewsletterAdminProfileSettingInput('abc@newsletter', false).updates.settings.admin_profiles_enabled).toBe(
			false
		)
	})

	it('rejects a non-newsletter jid with Boom 400', () => {
		const captured = captureThrow(() => toNewsletterAdminProfileSettingInput('abc@g.us', true))
		expect(captured).toBeInstanceOf(Boom)
		expect((captured as Boom).output.statusCode).toBe(400)
	})

	it('rejects a non-boolean setting with Boom 400', () => {
		const captured = captureThrow(() =>
			toNewsletterAdminProfileSettingInput('abc@newsletter', 'yes' as unknown as boolean)
		)
		expect(captured).toBeInstanceOf(Boom)
		expect((captured as Boom).output.statusCode).toBe(400)
	})
})

describe('newsletter MEX wire shape (stubbed query, no network)', () => {
	const stubQuery = (dataPath: string, payload: unknown) => {
		const calls: BinaryNode[] = []
		const query = async (node: BinaryNode): Promise<BinaryNode> => {
			calls.push(node)
			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'result',
						attrs: {},
						content: Buffer.from(JSON.stringify({ data: { [dataPath]: payload } }), 'utf-8')
					}
				]
			}
		}

		return { calls, query }
	}

	const sentVariables = (node: BinaryNode) => {
		const queryNode = (node.content as BinaryNode[])[0]!
		return {
			queryId: queryNode.attrs.query_id,
			variables: JSON.parse((queryNode.content as Buffer).toString('utf-8')).variables
		}
	}

	it('metadata query carries normalized type and view_role', async () => {
		const { calls, query } = stubQuery(XWAPaths.xwa2_newsletter_metadata, { id: 'abc@newsletter' })
		const result = await executeWMexQuery<{ id: string }>(
			{
				fetch_creation_time: true,
				fetch_full_image: true,
				fetch_viewer_metadata: true,
				input: toNewsletterMetadataInput('invite', 'invite-code', 'guest')
			},
			QueryIds.METADATA,
			XWAPaths.xwa2_newsletter_metadata,
			query,
			() => 'test-tag'
		)

		expect(result).toEqual({ id: 'abc@newsletter' })
		expect(calls).toHaveLength(1)
		const sent = sentVariables(calls[0]!)
		expect(sent.queryId).toBe(QueryIds.METADATA)
		expect(sent.variables.input).toEqual({ key: 'invite-code', type: 'INVITE', view_role: 'GUEST' })
	})

	it('admin profile mutation carries only settings.admin_profiles_enabled', async () => {
		const { calls, query } = stubQuery(XWAPaths.xwa2_newsletter_update, { id: 'abc@newsletter', state: { type: 'ON' } })
		const result = await executeWMexQuery<{ id: string }>(
			toNewsletterAdminProfileSettingInput('abc@newsletter', true),
			QueryIds.UPDATE_ADMIN_PROFILE_SETTING,
			XWAPaths.xwa2_newsletter_update,
			query,
			() => 'test-tag'
		)

		expect(result.id).toBe('abc@newsletter')
		const sent = sentVariables(calls[0]!)
		expect(sent.queryId).toBe(QueryIds.UPDATE_ADMIN_PROFILE_SETTING)
		expect(sent.variables).toEqual({
			newsletter_id: 'abc@newsletter',
			updates: { settings: { admin_profiles_enabled: true } }
		})
	})
})

const captureThrow = (fn: () => unknown): unknown => {
	try {
		fn()
	} catch (err) {
		return err
	}

	throw new Error('expected function to throw')
}
