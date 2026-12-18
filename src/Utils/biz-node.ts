import { randomBytes } from 'crypto'
import { proto } from '../../WAProto/index.js'
import type { BinaryNode, BinaryNodeAttributes } from '../WABinary'
import { normalizeMessageContent } from './messages'
import { getNativeFlowNameForButtons } from './native-flow'

const FLOWS_MAP: Record<string, boolean> = {
	mpm: true,
	cta_catalog: true,
	send_location: true,
	call_permission_request: true,
	wa_payment_transaction_details: true,
	automated_greeting_message_view_catalog: true
}

/**
 * Nodo `<biz>` para mensajes interactivos (botones/lista/plantilla/carrusel).
 * WhatsApp solo muestra un mensaje interactivo native-flow cuando el stanza
 * lleva este nodo junto al payload cifrado; sin él, el servidor acepta el
 * mensaje pero Web muestra "cannot be loaded" y el teléfono lo oculta.
 *
 * La forma genérica es mínima (`attrs: {}` y solo el hijo `interactive` o
 * `list`): la forma completa, con los atributos de empresa administrada por
 * Meta (`actual_actors`/`host_storage`/`privacy_mode_ts`) y el hijo
 * `quality_control`, es lo que dispara la nota "Actualmente, esta empresa
 * está usando un servicio seguro de Meta para administrar este chat" (y el
 * aviso de cifrado) en el cliente. La forma mínima se verificó en vivo el
 * 2026-12-11: los botones se muestran y la nota no sale.
 *
 * Los flujos de comercio/pago (FLOWS_MAP y review_and_pay/payment_info)
 * conservan la forma completa: ahí la nota de empresa es esperada y los
 * atributos pueden ser necesarios para que el flujo funcione.
 *
 * Devuelve `undefined` si el mensaje no es interactivo.
 */
export const getBizBinaryNode = (message: proto.IMessage): BinaryNode | undefined => {
	const normalized = normalizeMessageContent(message)
	const flowMsg = normalized?.interactiveMessage?.nativeFlowMessage
	const firstButtonName = flowMsg?.buttons?.[0]?.name
	const qualityContent: BinaryNode = {
		tag: 'quality_control',
		attrs: {
			decision_id: randomBytes(20).toString('hex'),
			source_type: 'third_party'
		},
		content: [{ tag: 'decision_source', attrs: { value: 'df' } }]
	}
	const bizAttributes: BinaryNodeAttributes = {
		actual_actors: '2',
		host_storage: '2',
		privacy_mode_ts: `${(Date.now() / 1_000) | 0}`
	}

	if (firstButtonName === 'review_and_pay' || firstButtonName === 'payment_info') {
		bizAttributes.native_flow_name = firstButtonName === 'review_and_pay' ? 'order_details' : firstButtonName
		return { tag: 'biz', attrs: bizAttributes, content: [qualityContent] }
	}

	if (firstButtonName && FLOWS_MAP[firstButtonName]) {
		return {
			tag: 'biz',
			attrs: bizAttributes,
			content: [
				{
					tag: 'interactive',
					attrs: { type: 'native_flow', v: '1' },
					content: [{ tag: 'native_flow', attrs: { v: '2', name: firstButtonName } }]
				},
				qualityContent
			]
		}
	}

	if (
		flowMsg ||
		normalized?.interactiveMessage?.carouselMessage ||
		normalized?.buttonsMessage ||
		normalized?.templateMessage
	) {
		// El nombre sigue al primer botón válido (cta_copy -> cta_copy);
		// carrusel/botones clásicos/plantilla y mezclas inválidas van 'mixed'.
		const flowName = flowMsg ? getNativeFlowNameForButtons(flowMsg.buttons) : 'mixed'
		return {
			tag: 'biz',
			attrs: {},
			content: [
				{
					tag: 'interactive',
					attrs: { type: 'native_flow', v: '1' },
					content: [{ tag: 'native_flow', attrs: { v: '9', name: flowName } }]
				}
			]
		}
	}

	if (normalized?.listMessage) {
		return {
			tag: 'biz',
			attrs: {},
			content: [{ tag: 'list', attrs: { v: '2', type: 'product_list' } }]
		}
	}

	return undefined
}

/** Alias del nodo biz (nombre usado en el PR #2933). */
export const getNativeFlowBizNode = getBizBinaryNode
