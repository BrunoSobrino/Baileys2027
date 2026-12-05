/**
 * src/Utils/sender-key-memory.ts
 *
 * Port de Elaina (src/Utils/sender-key-memory.js, MIT).
 * Utilidades en memoria para sender keys de grupos: elegir destinatarios que
 * aún no tienen la clave, marcar entregados y resumir resets.
 * Funciones puras sobre mapas en memoria, sin I/O ni dependencias.
 */

import type { BinaryNode } from '../WABinary'

export type SenderKeyMap = Record<string, boolean>

export const pickSenderKeyRecipients = (
	devices: Array<{ jid?: string } | undefined | null>,
	senderKeyMap: SenderKeyMap,
	{ force = false, skip }: { force?: boolean; skip?: (device: { jid?: string }) => boolean } = {}
): string[] => {
	const recipients: string[] = []
	for (const device of devices) {
		const deviceJid = device?.jid
		if (!deviceJid) {
			continue
		}

		if (!force && senderKeyMap[deviceJid]) {
			continue
		}

		if (skip && skip(device)) {
			continue
		}

		recipients.push(deviceJid)
	}

	return recipients
}

export const deliveredSenderKeyJids = (nodes: Array<BinaryNode | undefined | null> | undefined | null): Set<string> => {
	const delivered = new Set<string>()
	for (const node of nodes || []) {
		const jid = node?.attrs?.jid
		if (jid) {
			delivered.add(jid)
		}
	}

	return delivered
}

export const senderKeyResetSummary = (
	stored: Record<string, Record<string, unknown> | undefined> | undefined | null,
	jid: string
) => {
	const devices = Object.keys(stored?.[jid] || {})
	return { jid, cleared: devices.length, devices }
}

export const commitSenderKeyDelivery = (
	senderKeyMap: SenderKeyMap,
	recipients: string[],
	nodes: Array<BinaryNode | undefined | null> | undefined | null
): { marked: string[]; skipped: string[] } => {
	const delivered = deliveredSenderKeyJids(nodes)
	const marked: string[] = []
	const skipped: string[] = []
	for (const jid of recipients) {
		if (delivered.has(jid)) {
			senderKeyMap[jid] = true
			marked.push(jid)
		} else {
			delete senderKeyMap[jid]
			skipped.push(jid)
		}
	}

	return { marked, skipped }
}
