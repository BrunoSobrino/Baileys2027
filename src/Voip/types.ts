/**
 * src/Voip/types.ts
 *
 * Estados de llamada del motor VoIP.
 *
 * Portado a TypeScript desde Elaina (`src/Voip/types.js`, MIT).
 * El stack VoIP se atribuye en el NOTICE.md de Elaina al proyecto
 * `baileys-caller` de ShellTear, portado a ESM.
 *
 * Los valores numéricos son los que reporta el motor WASM de WhatsApp Web
 * (`whatsapp.wasm`); no cambiarlos: `signaling.js` y `wasm-engine.js`
 * comparan contra ellos.
 */

/** Estados de una llamada, tal como los reporta el motor WASM. */
export const CallState = Object.freeze({
	Idle: 0,
	Calling: 1,
	PreacceptReceived: 2,
	ReceivedCall: 3,
	AcceptSent: 4,
	AcceptReceived: 5,
	Active: 6,
	ActiveElsewhere: 7,
	Ending: 13
} as const)

/** Uno de los valores de {@link CallState}. */
export type CallStateValue = (typeof CallState)[keyof typeof CallState]

export default CallState
