import { getBizBinaryNode, getNativeFlowBizNode } from '../../Utils/biz-node'
import { getNativeFlowNameByButtonName, getNativeFlowNameForButtons } from '../../Utils/native-flow'

const minimalNodeNamed = (name: string) => ({
	tag: 'biz',
	attrs: {},
	content: [
		{
			tag: 'interactive',
			attrs: { type: 'native_flow', v: '1' },
			content: [{ tag: 'native_flow', attrs: { v: '9', name } }]
		}
	]
})

// Forma mínima verificada en vivo (2026-12-11): los botones se muestran y
// WhatsApp no pone la nota de empresa administrada por Meta.
const minimalMixedNode = {
	tag: 'biz',
	attrs: {},
	content: [
		{
			tag: 'interactive',
			attrs: { type: 'native_flow', v: '1' },
			content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }]
		}
	]
}

const minimalListNode = {
	tag: 'biz',
	attrs: {},
	content: [{ tag: 'list', attrs: { v: '2', type: 'product_list' } }]
}

const qualityControlNode = {
	tag: 'quality_control',
	attrs: {
		decision_id: expect.any(String),
		source_type: 'third_party'
	},
	content: [{ tag: 'decision_source', attrs: { value: 'df' } }]
}

describe('getBizBinaryNode', () => {
	it('returns the minimal node for a native-flow interactive message', () => {
		const node = getBizBinaryNode({
			interactiveMessage: {
				nativeFlowMessage: {
					buttons: [{ name: 'quick_reply', buttonParamsJson: '{"display_text":"Ping","id":".ping"}' }]
				}
			}
		})

		expect(node).toEqual(minimalNodeNamed('quick_reply'))
	})

	it('names the flow of the first valid button (cta_copy)', () => {
		const node = getBizBinaryNode({
			interactiveMessage: {
				nativeFlowMessage: {
					buttons: [{ name: 'cta_copy', buttonParamsJson: '{"display_text":"Copiar","copy_code":"SAVE10"}' }]
				}
			}
		})

		expect(node).toEqual(minimalNodeNamed('cta_copy'))
	})

	it('names single_select instead of mixed', () => {
		const node = getBizBinaryNode({
			interactiveMessage: {
				nativeFlowMessage: {
					buttons: [{ name: 'single_select', buttonParamsJson: '{"title":"Menu","sections":[]}' }]
				}
			}
		})

		expect(node).toEqual(minimalNodeNamed('single_select'))
	})

	it('falls back to mixed when quick_reply is mixed with other buttons', () => {
		const node = getBizBinaryNode({
			interactiveMessage: {
				nativeFlowMessage: {
					buttons: [
						{ name: 'cta_url', buttonParamsJson: '{}' },
						{ name: 'quick_reply', buttonParamsJson: '{}' }
					]
				}
			}
		})

		expect(node).toEqual(minimalMixedNode)
	})

	it('falls back to mixed for unknown or prototype-property button names', () => {
		expect(getNativeFlowNameByButtonName('constructor')).toBeUndefined()
		expect(getNativeFlowNameByButtonName('toString')).toBeUndefined()
		expect(getNativeFlowNameForButtons([{ name: 'constructor' }])).toBe('mixed')
		expect(getNativeFlowNameForButtons([])).toBe('mixed')
		expect(getNativeFlowNameForButtons(undefined)).toBe('mixed')
	})

	it('falls back to mixed when the grouping limit is exceeded', () => {
		const buttons = Array.from({ length: 4 }, () => ({ name: 'cta_url' }))
		expect(getNativeFlowNameForButtons(buttons)).toBe('mixed')
	})

	it('returns the minimal node for a carousel message', () => {
		const node = getBizBinaryNode({
			interactiveMessage: {
				carouselMessage: {}
			}
		})

		expect(node).toEqual(minimalMixedNode)
	})

	it('returns the minimal node for a buttons message', () => {
		const node = getBizBinaryNode({
			buttonsMessage: {
				contentText: 'Botones de prueba',
				footerText: 'TheMystic-Bot',
				buttons: [{ buttonId: '.ping', buttonText: { displayText: 'Ping' }, type: 1 }],
				headerType: 6
			}
		})

		expect(node).toEqual(minimalMixedNode)
	})

	it('returns the minimal node for a template message', () => {
		const node = getBizBinaryNode({
			templateMessage: {
				hydratedTemplate: {
					hydratedContentText: 'Plantilla de prueba'
				}
			}
		})

		expect(node).toEqual(minimalMixedNode)
	})

	it('returns the minimal list node for a list message', () => {
		const node = getBizBinaryNode({
			listMessage: {
				title: 'Lista de prueba',
				buttonText: 'Ver opciones',
				listType: 1
			}
		})

		expect(node).toEqual(minimalListNode)
	})

	it('keeps the full shape for commerce flows', () => {
		const node = getBizBinaryNode({
			interactiveMessage: {
				nativeFlowMessage: {
					buttons: [{ name: 'cta_catalog', buttonParamsJson: '{}' }]
				}
			}
		})

		expect(node).toEqual({
			tag: 'biz',
			attrs: {
				actual_actors: '2',
				host_storage: '2',
				privacy_mode_ts: expect.any(String)
			},
			content: [
				{
					tag: 'interactive',
					attrs: { type: 'native_flow', v: '1' },
					content: [{ tag: 'native_flow', attrs: { v: '2', name: 'cta_catalog' } }]
				},
				qualityControlNode
			]
		})
	})

	it('keeps the full shape for review_and_pay', () => {
		const node = getBizBinaryNode({
			interactiveMessage: {
				nativeFlowMessage: {
					buttons: [{ name: 'review_and_pay', buttonParamsJson: '{}' }]
				}
			}
		})

		expect(node).toEqual({
			tag: 'biz',
			attrs: {
				actual_actors: '2',
				host_storage: '2',
				privacy_mode_ts: expect.any(String),
				native_flow_name: 'order_details'
			},
			content: [qualityControlNode]
		})
	})

	it('keeps the full shape for payment_info', () => {
		const node = getBizBinaryNode({
			interactiveMessage: {
				nativeFlowMessage: {
					buttons: [{ name: 'payment_info', buttonParamsJson: '{}' }]
				}
			}
		})

		expect(node).toEqual({
			tag: 'biz',
			attrs: {
				actual_actors: '2',
				host_storage: '2',
				privacy_mode_ts: expect.any(String),
				native_flow_name: 'payment_info'
			},
			content: [qualityControlNode]
		})
	})

	it('returns undefined for a non-interactive message', () => {
		expect(getBizBinaryNode({ conversation: 'hola' })).toBeUndefined()
		expect(getBizBinaryNode({})).toBeUndefined()
	})

	it('exposes getNativeFlowBizNode as an alias', () => {
		expect(getNativeFlowBizNode).toBe(getBizBinaryNode)
	})
})
