import { proto } from '../../../WAProto/index.js'
import type { WAMessage } from '../../Types'
import { getMediaVariant, getMediaVariants } from '../../Utils/media-variants'

const jid = '123@s.whatsapp.net'
const key = (id: string) => ({ remoteJid: jid, fromMe: false, id })

const media = (
	id: string,
	type: 'imageMessage' | 'videoMessage',
	paired?: proto.ContextInfo.PairedMediaType
): WAMessage =>
	({
		key: key(id),
		message: {
			[type]: {
				url: `https://example.test/${id}`,
				contextInfo: paired === undefined ? undefined : { pairedMediaType: paired }
			}
		}
	}) as WAMessage

const associated = (
	message: WAMessage,
	parent: string,
	associationType: proto.MessageAssociation.AssociationType
): WAMessage => {
	message.message!.messageContextInfo = { messageAssociation: { associationType, parentMessageKey: key(parent) } }
	return message
}

describe('getMediaVariants', () => {
	it('groups an HD image child with its parent and picks the child as best', () => {
		const parent = media('parent', 'imageMessage', proto.ContextInfo.PairedMediaType.SD_IMAGE_PARENT)
		const child = associated(
			media('child', 'imageMessage', proto.ContextInfo.PairedMediaType.HD_IMAGE_CHILD),
			'parent',
			proto.MessageAssociation.AssociationType.HD_IMAGE_DUAL_UPLOAD
		)

		const groups = getMediaVariants([parent, child])
		expect(groups).toHaveLength(1)
		expect(groups[0]!.parent).toBe(parent)
		expect(groups[0]!.variants).toHaveLength(2)
		expect(groups[0]!.best?.message).toBe(child)
		expect(groups[0]!.best?.quality).toBe('hd')

		expect(getMediaVariant(parent, [parent, child])).toBe(child)
		expect(getMediaVariant(child, [parent, child])).toBe(child)
		expect(getMediaVariant(parent, [parent, child], { quality: 'sd' })).toBe(parent)
		expect(getMediaVariant(parent, [parent, child], { quality: 'hd' })).toBe(child)
	})

	it('groups a child that arrives before its parent', () => {
		const parent = media('parent', 'videoMessage', proto.ContextInfo.PairedMediaType.SD_VIDEO_PARENT)
		const child = associated(
			media('child', 'videoMessage', proto.ContextInfo.PairedMediaType.HEVC_VIDEO_CHILD),
			'parent',
			proto.MessageAssociation.AssociationType.HEVC_VIDEO_DUAL_UPLOAD
		)

		const groups = getMediaVariants([child, parent])
		expect(groups[0]!.best?.message).toBe(child)
		expect(groups[0]!.best?.quality).toBe('hevc')
	})

	it('returns a standalone message unchanged', () => {
		const standalone = media('standalone', 'imageMessage')
		expect(getMediaVariants([standalone])).toEqual([])
		expect(getMediaVariant(standalone, [standalone])).toBe(standalone)
	})

	it('does not treat an album child as a quality variant', () => {
		const parent = media('parent', 'imageMessage', proto.ContextInfo.PairedMediaType.SD_IMAGE_PARENT)
		const album = associated(
			media('album', 'imageMessage', proto.ContextInfo.PairedMediaType.HD_IMAGE_CHILD),
			'parent',
			proto.MessageAssociation.AssociationType.MEDIA_ALBUM
		)

		expect(getMediaVariants([parent, album])).toEqual([])
	})
})
