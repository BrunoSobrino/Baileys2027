/**
 * src/Voip/wasm-engine.ts
 *
 * Motor VoIP: carga el motor de llamadas de WhatsApp Web (`whatsapp.wasm`,
 * vendored) con `WebAssembly.compile`, lo corre en `worker_threads` y le
 * inyecta los callbacks JS (señalización, relay, captura/reproducción de
 * audio, captura de vídeo/pantalla, HKDF/HMAC).
 *
 * Portado a TypeScript desde Elaina (`src/Voip/wasm-engine.js`, MIT).
 * El stack VoIP se atribuye en el NOTICE.md de Elaina al proyecto
 * `baileys-caller` de ShellTear, portado a ESM.
 *
 * RIESGOS (heredados del origen, anotados a propósito):
 * - El WASM (9,8 MB) y los bundles `loader.js` / `worker-modules.js` son
 *   código de Meta vendored sin auditar: los hashes SHA-256 se verificaron
 *   contra el README de Elaina el 2026-12-05 (ver informe del lote) y
 *   coinciden, pero "coincide con lo declarado" no es una auditoría del
 *   binario. El WASM no abre sockets: el tráfico sale por `signaling.ts`
 *   y `relay-transport.ts`.
 * - El loader se ejecuta con `vm.runInContext` en un contexto con un
 *   `Atomics` real y un pool de pthreads (20 workers). Es el entorno que
 *   el motor espera; no es un sandbox de seguridad.
 * - `CALL_WASM_AB_PROPS_JSON` (env): permite sobreescribir las AB props
 *   del motor con un JSON. Solo la pone quien opera el bot.
 * - Sin dependencias nuevas. `worker-bootstrap.ts` (compilado) debe estar
 *   junto a este archivo tras el build: `resolveWorkerScriptPath()` lo
 *   busca como `worker-bootstrap.js` (o `.mts` en desarrollo).
 */

import { randomFillSync } from 'node:crypto'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as vm from 'node:vm'
import type { TransferListItem } from 'node:worker_threads'
import { Worker } from 'node:worker_threads'

const voipDir = path.dirname(fileURLToPath(import.meta.url))
const CALL_WASM_AB_PROPS_JSON = process.env.CALL_WASM_AB_PROPS_JSON ?? ''
const PTHREAD_POOL_SIZE = 20
const VOIP_READY_TIMEOUT_MS = 15_000

const parseJsonObjectEnv = (raw: string): Record<string, unknown> => {
	if (!raw) {
		return {}
	}

	try {
		const parsed = JSON.parse(raw)
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			return parsed
		}
	} catch {}

	return {}
}

const toByteArray = (input: unknown): Uint8Array => {
	if (!input) {
		return new Uint8Array(0)
	}

	if (input instanceof Uint8Array) {
		return input
	}

	if (typeof input === 'string') {
		return new TextEncoder().encode(input)
	}

	if (ArrayBuffer.isView(input)) {
		return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
	}

	if (input instanceof ArrayBuffer) {
		return new Uint8Array(input)
	}

	if (typeof input === 'object' && typeof (input as { length?: unknown }).length === 'number') {
		const arr = new Uint8Array((input as { length: number }).length)
		for (let i = 0; i < arr.length; i += 1) {
			arr[i] = (input as Record<number, number>)[i] ?? 0
		}

		return arr
	}

	return new Uint8Array(0)
}

const filterWorkerStderr = (chunk: unknown): void => {
	const line = String(chunk).trim()
	if (line && !line.startsWith('voip:') && !line.startsWith('still waiting')) {
		process.stderr.write(chunk as string)
	}
}

/** Config de captura (audio o vídeo) que reporta el motor. */
export interface CaptureConfig {
	sampleRate?: number
	channels?: number
	bitsPerSample?: number
	framesPerChunk?: number
	width?: number
	height?: number
	fps?: number
	raw?: unknown
}

export interface VideoCaptureConfig {
	width: number
	height: number
	fps: number
	raw: unknown
}

const normalizeVideoCaptureConfig = (data: any): VideoCaptureConfig => ({
	width: Math.trunc(Number(data?.width ?? data?.frame_width ?? data?.frameWidth ?? 0)) || 640,
	height: Math.trunc(Number(data?.height ?? data?.frame_height ?? data?.frameHeight ?? 0)) || 480,
	fps: Math.trunc(Number(data?.fps ?? data?.frame_rate ?? data?.frameRate ?? data?.max_framerate ?? 0)) || 24,
	raw: data
})

const resolveWorkerScriptPath = (): string => {
	const compiled = path.join(voipDir, 'worker-bootstrap.js')
	return fs.existsSync(compiled) ? compiled : path.join(voipDir, 'worker-bootstrap.mts')
}

/** Callbacks que el motor WASM invoca en el lado JS. */
export interface WasmEngineCallbacks {
	onSignalingXmpp?: (peerJid: string, callId: string, xmlPayload: Uint8Array) => unknown
	onCallEvent?: (eventType: number, eventData: string) => void
	sendDataToRelay?: (data: Uint8Array, ip: string, port: number) => void
	onAudioCaptureInit?: (config: CaptureConfig) => void
	onAudioCaptureStart?: () => void
	onAudioCaptureStop?: () => void
	onAudioPlaybackInit?: (config: CaptureConfig) => void
	onAudioPlaybackData?: (audioData: Float32Array) => void
	onAudioPlaybackStart?: () => void
	onAudioPlaybackStop?: () => void
	onVideoCaptureStart?: (config: VideoCaptureConfig) => void
	onVideoCaptureStop?: () => void
	onVideoFrameConsumed?: () => void
	onDesktopCaptureStart?: (config: VideoCaptureConfig) => void
	onDesktopCaptureStop?: () => void
	onLog?: (level: string, message: string) => void
	onVoipReady?: () => void
	cryptoHkdf?: (key: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) => Uint8Array
	hmacSha256?: (data: Uint8Array, key: Uint8Array) => Uint8Array
}

/** Opciones del stack VoIP (AB props con valores por defecto). */
export interface WasmEngineOptions {
	heartbeatInterval?: number
	lobbyTimeout?: number
	maxParticipantsScreenShare?: number
	maxGroupSizeLongRingtone?: number
	logLevel?: number
	[key: string]: unknown
}

export interface WasmEngineConfig {
	wasmPath?: string
	wasmBinary?: Uint8Array | Buffer
	resourcesPath?: string
	storageDir?: string
	loaderCode?: string
	workerModulesCode?: string
	loaderModuleName?: string
	enableLogs?: boolean
	/** Loop que pide audio entrante al WASM cada 16 ms. Sin oyente de audio es CPU pura sobre el socket del bot. */
	audioPlaybackLoop?: boolean
	/** Workers pthread del motor. En pool se reparte entre motores. */
	pthreadPoolSize?: number
	options?: WasmEngineOptions
	callbacks?: WasmEngineCallbacks
}

interface ResolvedWasmEngineConfig {
	wasmPath: string
	wasmBinary?: Uint8Array | Buffer
	resourcesPath: string
	storageDir: string
	loaderCode?: string
	workerModulesCode?: string
	loaderModuleName?: string
	enableLogs: boolean
	audioPlaybackLoop: boolean
	options: WasmEngineOptions
	callbacks?: WasmEngineCallbacks
}

export interface StartCallOptions {
	peerJid: string
	peerList?: string[]
	callId: string
	isVideo?: boolean
	peerPn?: string
	isLidCall?: boolean
	isFromDialer?: boolean
	extraData?: Uint8Array | Buffer
}

export interface StartGroupCallOptions {
	pnUserJids?: string[]
	lidUserJids?: string[]
	deviceJidsCsv?: string[]
	callId: string
	isVideo?: boolean
	groupJid?: string
	isLightWeight?: boolean
	scheduleId?: string
	chatName?: string
	chatIcon?: string
	callFromUI?: number
	lobbyEntryType?: number
	username?: string
}

export interface JoinOngoingCallOptions {
	callId: string
	callCreatorJid: string
	initialPeerJid?: string
	pnUserJids?: string[]
	lidUserJids?: string[]
	deviceJidsCsv?: string[]
	isVideo?: boolean
	groupJid?: string
	initialGroupTransactionId?: number
	callCreatorIsNotContact?: boolean
	callLinkCode?: string
	isLightweight?: boolean
	scheduledId?: string
	joinAndAccept?: boolean
	chatName?: string
	lobbyEntryType?: number
	isDeviceSwitch?: boolean
}

/** La plataforma del peer viaja como texto ("android"); nunca NaN. */
export const normalizePeerPlatform = (platform?: string | number): string => {
	const value = String(platform ?? '').trim()
	return !value || value === 'NaN' ? '0' : value
}

export interface SignalingOfferMessage {
	payload: string
	peerPlatform?: string | number
	peerAppVersion?: string | number
	epochId?: string | number
	timestamp?: string | number
	isOffline?: boolean
	isOfferNotContact?: boolean
	peerJid?: string
	tcToken?: Uint8Array | Buffer
}

export interface SignalingMessage {
	payload: string
	peerPlatform?: string | number
	peerAppVersion?: string | number
	epochId?: string | number
	timestamp?: string | number
	isOffline?: boolean
	peerJid?: string
	tcToken?: Uint8Array | Buffer
}

export interface SignalingAckMessage {
	payload: string
	ackError?: string | number
	msgType?: string
	peerJid?: string
	extraData?: Uint8Array | Buffer
}

export interface SignalingReceiptMessage {
	payload: string
	peerJid?: string
	tcToken?: Uint8Array | Buffer
}

export interface WorkerData {
	wasmPath?: string
	wasmBinary?: Uint8Array | Buffer
	workerModulesCode?: string
	loaderCode?: string
	loaderModuleName?: string
	resourcesPath?: string
	storageDir?: string
	enableLogs?: boolean
}

type MessageListener = (data: any) => void
type NotifyCallbacks = (callbackName: string, data: any) => void

/**
 * Puerto de mensajes sobre un `worker_threads` Worker, con la forma que
 * espera el loader del WASM (comandos `load`/`run`, callbacks).
 */
class NodeWorkerMessagePort {
	#listeners = new Map<string, Set<MessageListener>>()
	#worker: Worker & {
		addEventListener?: (type: string, listener: (ev: any) => void) => void
	}
	#notifyCallbacks: NotifyCallbacks | undefined
	fullyConnected: Promise<NodeWorkerMessagePort>
	name: string
	workerID = 0
	pthread_ptr = 0

	constructor(
		worker: Worker & {
			addEventListener?: (type: string, listener: (ev: any) => void) => void
		},
		name = 'WAWebVoipWebWasmWorker',
		notifyCallbacks?: NotifyCallbacks
	) {
		this.#worker = worker
		this.#notifyCallbacks = notifyCallbacks
		this.name = name
		this.fullyConnected = new Promise(resolve => {
			const loadedHandler: MessageListener = msg => {
				if (msg?.cmd === 'loaded') {
					this.workerID = msg.workerID ?? 0
					resolve(this)
				}
			}

			this.addMessageListener('cmd', loadedHandler)
		})
		if (typeof worker.on === 'function') {
			worker.on('message', (data: any) => this.#handleMessage(data))
			worker.on('error', () => {})
		} else if (typeof worker.addEventListener === 'function') {
			worker.addEventListener('message', (ev: any) => this.#handleMessage(ev?.data ?? ev))
		}
	}

	postMessage = (msg: any, transferList?: readonly TransferListItem[]): void => {
		const out = msg && typeof msg === 'object' && msg.cmd && !msg.type ? { ...msg, type: 'cmd' } : msg
		this.#worker.postMessage(out, transferList)
	}

	addMessageListener = (type: string, handler: MessageListener): MessageListener => {
		let set = this.#listeners.get(type)
		if (!set) {
			set = new Set()
			this.#listeners.set(type, set)
		}

		set.add(handler)
		return handler
	}

	removeMessageListener = (type: string, handler: MessageListener): boolean =>
		this.#listeners.get(type)?.delete(handler) ?? false

	removeAllMessageListeners = (type?: string): void => {
		if (type) {
			this.#listeners.get(type)?.clear()
		} else {
			this.#listeners.clear()
		}
	}

	terminate = (): void => {
		void this.#worker.terminate()
	}

	close = (): void => {}

	isWrappingVirtualMessagePort = (): boolean => false

	getWorker = (): Worker => this.#worker

	#handleMessage(data: any): void {
		if (!data || typeof data !== 'object') {
			return
		}

		if (data.type === 'callback' || data.type === 'waWasmWorkerCompatibleCallback') {
			let callbackName: string | undefined
			let callbackArgs: Record<string, any> | undefined
			if (data.__name) {
				callbackName = data.__name
				callbackArgs = {}
				for (const key in data) {
					if (key !== 'type' && key !== '__name' && key !== 'prototype' && key !== 'args' && !key.startsWith('__')) {
						callbackArgs[key] = data[key]
					}
				}
			} else if (data.name) {
				callbackName = data.name
				callbackArgs = data.args ?? {}
			} else if (data.payload?.name) {
				callbackName = data.payload.name
				callbackArgs = data.payload.args ?? {}
			} else {
				return
			}

			if (!callbackName) {
				return
			}

			if (callbackName === 'onSignalingXmpp' && (!callbackArgs || Object.keys(callbackArgs).length === 0)) {
				callbackArgs = {
					peerJid: data.peerJid,
					callId: data.callId,
					xmlPayload: data.xmlPayload
				}
			}

			let listenerData: Record<string, any> = callbackArgs ?? {}
			if (
				!callbackArgs ||
				Object.keys(callbackArgs).length === 0 ||
				(Object.keys(callbackArgs).length === 1 && callbackArgs.prototype)
			) {
				listenerData = {}
				for (const key in data) {
					if (key !== 'type' && key !== '__name' && key !== 'prototype' && key !== 'args' && !key.startsWith('__')) {
						listenerData[key] = data[key]
					}
				}
			} else if (callbackName === 'sendDataToRelay') {
				listenerData = { ...callbackArgs }
				if (data.data !== undefined) {
					listenerData.data = data.data
				}

				if (data.len !== undefined) {
					listenerData.len = data.len
				}

				if (data.ip !== undefined) {
					listenerData.ip = data.ip
				}

				if (data.port !== undefined) {
					listenerData.port = data.port
				}
			} else if (callbackName === 'onCallEvent') {
				listenerData = { ...callbackArgs }
				if (data.eventType !== undefined) {
					listenerData.eventType = data.eventType
				}

				if (data.userData !== undefined) {
					listenerData.userData = data.userData
				}

				if (data.eventDataJson !== undefined) {
					listenerData.eventDataJson = data.eventDataJson
				}
			}

			this.#notifyCallbacks?.(callbackName, listenerData)
			return
		}

		const dispatch = (key: string): void => {
			if (!key) {
				return
			}

			for (const handler of this.#listeners.get(key) ?? []) {
				try {
					handler(data)
				} catch {}
			}
		}

		dispatch(data.type)
		if (data.cmd !== data.type) {
			dispatch(data.cmd)
		}
	}
}

/**
 * Carga y opera el motor VoIP de WhatsApp Web en Node: compila el WASM,
 * ejecuta el loader en un contexto `vm`, levanta el pool de pthreads y
 * expone la API de llamadas que consume `VoipClient`.
 */
export class WasmEngine {
	#jsWorkers = new Set<Worker>()
	#globalCallbackListeners = new Map<string, Set<(data: any) => void>>()
	#config: ResolvedWasmEngineConfig
	#instance: any = null
	#initialized = false
	#moduleRegistry = new Map<string, { deps: any; factory: any; exports: any }>()
	#vmContext: vm.Context | null = null
	#unusedWorkers: NodeWorkerMessagePort[] = []
	#runningWorkers: NodeWorkerMessagePort[] = []
	#pthreads: Record<number, NodeWorkerMessagePort> = {}
	#nextWorkerID = 1
	#wasmModule: WebAssembly.Module | null = null
	#wasmMemory: WebAssembly.Memory | null = null
	#removeRunDependencyCallback: ((dep: string) => void) | null = null
	#workersLoadedCount = 0
	#pthreadPoolSize: number
	#audioPlaybackLoopInterval: ReturnType<typeof setInterval> | null = null
	#audioPlaybackBuffer: number | null = null
	#isPlaybackActive = false
	#voipStackInitialized = false
	#voipStackInitPromise: Promise<void> | null = null
	#voipReadyResolver: (() => void) | null = null
	#voipReadyPromise: Promise<void> | null = null
	#workerModulesCode = ''
	#loaderCode = ''

	constructor(config: WasmEngineConfig = {}) {
		this.#pthreadPoolSize = Math.max(
			2,
			Math.min(PTHREAD_POOL_SIZE, Math.round(config.pthreadPoolSize ?? PTHREAD_POOL_SIZE) || PTHREAD_POOL_SIZE)
		)
		const basePath = config.resourcesPath
			? path.isAbsolute(config.resourcesPath)
				? config.resourcesPath
				: path.resolve(process.cwd(), config.resourcesPath)
			: path.resolve(voipDir, '..')
		const wasmPath = config.wasmPath
			? path.isAbsolute(config.wasmPath)
				? config.wasmPath
				: path.resolve(process.cwd(), config.wasmPath)
			: path.join(basePath, 'assets', 'wasm', 'whatsapp.wasm')
		this.#config = {
			...config,
			storageDir: config.storageDir
				? path.isAbsolute(config.storageDir)
					? config.storageDir
					: path.resolve(process.cwd(), config.storageDir)
				: path.join(tmpdir(), 'elaina-voip'),
			wasmPath,
			resourcesPath: basePath,
			enableLogs: config.enableLogs ?? true,
			audioPlaybackLoop: config.audioPlaybackLoop ?? true,
			options: {
				heartbeatInterval: 30,
				lobbyTimeout: 1,
				maxParticipantsScreenShare: 32,
				maxGroupSizeLongRingtone: 32,
				...config.options
			}
		}
	}

	async initialize(): Promise<void> {
		if (this.#initialized) {
			throw new Error('WasmEngine already initialized')
		}

		const voipStorageDir = this.#config.storageDir
		try {
			if (!fs.existsSync(voipStorageDir)) {
				fs.mkdirSync(voipStorageDir, { recursive: true })
			}
		} catch {}

		const loaderFile = path.join(this.#config.resourcesPath, 'assets', 'wasm', 'loader.js')
		const workerFile = path.join(this.#config.resourcesPath, 'assets', 'wasm', 'worker-modules.js')
		if (!this.#config.wasmBinary && !fs.existsSync(this.#config.wasmPath)) {
			throw new Error(
				`WhatsApp VoIP WASM not found at ${this.#config.wasmPath}. Point wasmPath at it, hand the bytes over as wasmBinary, or put whatsapp.wasm, loader.js and worker-modules.js under <resourcesPath>/assets/wasm/.`
			)
		}

		const wasmBuffer = this.#config.wasmBinary
			? Buffer.from(this.#config.wasmBinary)
			: fs.readFileSync(this.#config.wasmPath)
		const diskWorkerCode = fs.existsSync(workerFile) ? fs.readFileSync(workerFile, 'utf8') : ''
		this.#workerModulesCode = this.#config.workerModulesCode ?? diskWorkerCode
		const workerBundleHasLoader =
			typeof this.#workerModulesCode === 'string' && /WAWebVoipWebWasmLoader/.test(this.#workerModulesCode)
		this.#loaderCode =
			this.#config.loaderCode ??
			(workerBundleHasLoader ? '' : fs.existsSync(loaderFile) ? fs.readFileSync(loaderFile, 'utf8') : '')
		if (!this.#loaderCode && !this.#workerModulesCode) {
			throw new Error('No loader/worker code available to initialize VoIP')
		}

		const memory = new WebAssembly.Memory({
			initial: 256,
			maximum: 32768,
			shared: true
		})
		this.#wasmMemory = memory
		this.#wasmModule = await WebAssembly.compile(wasmBuffer)
		const vmContext = this.#createVMContext(memory)
		this.#vmContext = vmContext
		const runModuleCode = (code: string): void => {
			if (code) {
				vm.runInContext(code, vmContext)
			}
		}

		runModuleCode(this.#workerModulesCode)
		runModuleCode(this.#loaderCode)
		vmContext.WAWebVoipWebWasmWorkerResource = this.#requireModule('WAWebVoipWebWasmWorkerResource')
		const loaderModuleNames = [
			this.#config.loaderModuleName,
			'WAWebVoipWebWasmLoader',
			'WAWebVoipWebWasmLoader.worker',
			'WAWebVoipWebWasmLoader_ProdLab_internal.worker',
			'WAWebVoipWebWasmLoader_ProdLabvideo_internal.worker'
		].filter((v, i, a) => !!v && a.indexOf(v) === i)
		let wasmLoader: ((args: Record<string, unknown>) => any) | null = null
		for (const moduleName of loaderModuleNames) {
			const candidate = this.#requireModule(moduleName as string)
			if (typeof candidate === 'function') {
				wasmLoader = candidate
				break
			}

			if (typeof candidate?.default === 'function') {
				wasmLoader = candidate.default
				break
			}
		}

		if (typeof wasmLoader !== 'function') {
			throw new Error(`No compatible WASM loader found. Tried: ${loaderModuleNames.join(', ')}`)
		}

		this.#registerGlobalCallbacks()
		await this.#initPThreadPool()
		const workersLoadingPromise = this.#loadWasmModuleToAllWorkers()
		const readyPromise = wasmLoader({
			wasmBinary: wasmBuffer,
			wasmMemory: memory,
			locateFile: () => this.#config.wasmPath,
			onRuntimeInitialized: () => {}
		})
		const [instance] = await Promise.all([readyPromise, workersLoadingPromise])
		this.#instance = instance
		this.#initialized = true
	}

	isInitialized(): boolean {
		return this.#initialized
	}

	stopAudioPlaybackLoop(): void {
		this.#stopAudioPlaybackLoop()
	}

	destroy(): void {
		this.#stopAudioPlaybackLoop()
		if (this.#instance && typeof this.#instance.endCall === 'function') {
			try {
				this.#instance.endCall(0, false)
			} catch {}
		}

		for (const worker of [...this.#runningWorkers, ...this.#unusedWorkers, ...this.#jsWorkers]) {
			try {
				void worker.terminate()
			} catch {}
		}

		this.#runningWorkers = []
		this.#unusedWorkers = []
		this.#jsWorkers.clear()
		this.#instance = null
		this.#vmContext = null
		this.#moduleRegistry.clear()
		this.#globalCallbackListeners.clear()
		this.#wasmModule = null
		this.#wasmMemory = null
		this.#initialized = false
	}

	initVoipStack(selfJid: string, meUserJid: string, selfLid: string): void {
		this.#ensureInitialized()
		if (this.#voipStackInitialized || this.#voipStackInitPromise) {
			return
		}

		this.#voipStackInitPromise = new Promise(resolveInit => {
			this.#voipReadyPromise = new Promise(readyResolve => {
				this.#voipReadyResolver = () => {
					this.#voipStackInitialized = true
					this.#voipReadyResolver = null
					this.#voipReadyPromise = null
					readyResolve()
				}
			})
			try {
				this.#applyDefaultAbProps()
				try {
					this.#instance.initVoipStack(selfJid, meUserJid, selfLid)
				} catch (modernErr: any) {
					if (
						modernErr?.name === 'BindingError' &&
						(String(modernErr?.message ?? '').includes('expected 8 args') ||
							String(modernErr?.message ?? '').includes('takes 8'))
					) {
						this.#instance.initVoipStack(selfJid, meUserJid, selfLid, true, 5, 0, 8, 16)
					} else {
						throw modernErr
					}
				}

				void Promise.race([
					this.#voipReadyPromise,
					new Promise(r => {
						setTimeout(() => {
							this.#voipStackInitialized = true
							r(undefined)
						}, VOIP_READY_TIMEOUT_MS)
					})
				]).finally(() => {
					this.#voipStackInitPromise = null
					resolveInit()
				})
			} catch {
				this.#voipReadyResolver = null
				this.#voipReadyPromise = null
				this.#voipStackInitPromise = null
				resolveInit()
			}
		})
	}

	async waitForVoipStackReady(): Promise<void> {
		if (this.#voipStackInitialized) {
			return
		}

		if (this.#voipStackInitPromise) {
			await this.#voipStackInitPromise
		} else {
			await new Promise(r => setTimeout(r, 100))
		}
	}

	isVoipStackReady(): boolean {
		return this.#voipStackInitialized
	}

	startCall(options: StartCallOptions): unknown {
		this.#ensureInitialized()
		const peers = this.#makeStringList(options.peerList ?? [options.peerJid])
		const tcToken = this.#createUint8List(options.extraData)
		const isLidCall = options.isLidCall ?? options.peerJid.includes('@lid')
		const isFromDialer = options.isFromDialer ?? false
		const peerJid = String(options.peerJid)
		try {
			try {
				return this.#instance.startVoipCall(
					peerJid,
					peers,
					options.callId,
					options.isVideo,
					options.peerPn,
					isLidCall,
					isFromDialer,
					tcToken
				)
			} catch (error: any) {
				if (error?.name !== 'BindingError') {
					throw error
				}

				return this.#instance.startVoipCall(
					peerJid,
					peers,
					options.callId,
					options.isVideo,
					options.peerPn,
					isFromDialer,
					tcToken
				)
			}
		} finally {
			peers?.delete?.()
			tcToken?.delete?.()
		}
	}

	startGroupCall(options: StartGroupCallOptions): unknown {
		this.#ensureInitialized()
		const pnUserJids = this.#makeStringList(options.pnUserJids ?? [])
		const lidUserJids = this.#makeStringList(options.lidUserJids ?? [])
		const deviceJidsCsv = this.#makeStringList(options.deviceJidsCsv ?? [])
		try {
			return this.#instance.startVoipGroupCall(
				pnUserJids,
				lidUserJids,
				deviceJidsCsv,
				options.callId,
				options.isVideo ?? false,
				options.groupJid,
				options.isLightWeight ?? false,
				options.scheduleId ?? '',
				options.chatName ?? '',
				options.chatIcon ?? '',
				options.callFromUI ?? 0,
				options.lobbyEntryType ?? 0,
				options.username ?? ''
			)
		} finally {
			pnUserJids?.delete?.()
			lidUserJids?.delete?.()
			deviceJidsCsv?.delete?.()
		}
	}

	joinOngoingCall(options: JoinOngoingCallOptions): unknown {
		this.#ensureInitialized()
		const pnUserJids = this.#makeStringList(options.pnUserJids ?? [])
		const lidUserJids = this.#makeStringList(options.lidUserJids ?? [])
		const deviceJidsCsv = this.#makeStringList(options.deviceJidsCsv ?? [])
		try {
			return this.#instance.joinVoipOngoingCall(
				options.callId,
				options.callCreatorJid,
				options.initialPeerJid ?? options.callCreatorJid,
				pnUserJids,
				lidUserJids,
				deviceJidsCsv,
				options.isVideo ?? false,
				options.groupJid ?? '',
				options.initialGroupTransactionId ?? 0,
				options.callCreatorIsNotContact ?? false,
				options.callLinkCode ?? '',
				options.isLightweight ?? false,
				options.scheduledId ?? '',
				options.joinAndAccept ?? true,
				options.chatName ?? '',
				options.lobbyEntryType ?? 0,
				options.isDeviceSwitch ?? false
			)
		} finally {
			pnUserJids?.delete?.()
			lidUserJids?.delete?.()
			deviceJidsCsv?.delete?.()
		}
	}

	acceptCall(isMicEnabled = true, isCameraEnabled = false): unknown {
		this.#ensureInitialized()
		return this.#instance.acceptCall(isMicEnabled, isCameraEnabled)
	}

	endCall(reason = 0, sendTerminate = true): void {
		this.#ensureInitialized()
		this.#instance.endCall(reason, sendTerminate)
	}

	setMute(muted: boolean): unknown {
		this.#ensureInitialized()
		return this.#instance.setCallMute(muted)
	}

	updateNetworkMedium(networkMedium: number, networkMtu = 0): void {
		this.#ensureInitialized()
		this.#instance.updateNetworkMedium?.(networkMedium, networkMtu)
	}

	handleSignalingOffer(msg: SignalingOfferMessage): void {
		this.#ensureInitialized()
		const tcTokenList = this.#createUint8List(msg.tcToken)
		try {
			this.#instance.handleIncomingSignalingOffer(
				msg.payload,
				normalizePeerPlatform(msg.peerPlatform),
				String(msg.peerAppVersion ?? '0'),
				String(msg.epochId ?? '0'),
				String(msg.timestamp ?? '0'),
				msg.isOffline ?? false,
				msg.isOfferNotContact ?? false,
				String(msg.peerJid),
				tcTokenList
			)
		} finally {
			tcTokenList?.delete?.()
		}
	}

	handleSignalingMessage(msg: SignalingMessage): void {
		this.#ensureInitialized()
		const tcTokenList = this.#createUint8List(msg.tcToken)
		try {
			this.#instance.handleIncomingSignalingMessage(
				msg.payload,
				normalizePeerPlatform(msg.peerPlatform),
				String(msg.peerAppVersion ?? '0'),
				String(msg.epochId ?? '0'),
				String(msg.timestamp ?? '0'),
				msg.isOffline ?? false,
				String(msg.peerJid),
				tcTokenList
			)
		} finally {
			tcTokenList?.delete?.()
		}
	}

	handleSignalingAck(msg: SignalingAckMessage): void {
		this.#ensureInitialized()
		const options = this.#createUint8List(msg.extraData)
		try {
			this.#instance.handleIncomingSignalingAck(
				msg.payload,
				String(msg.ackError ?? '0'),
				String(msg.msgType ?? ''),
				msg.peerJid ?? '',
				options
			)
		} finally {
			options?.delete?.()
		}
	}

	handleSignalingReceipt(msg: SignalingReceiptMessage): void {
		this.#ensureInitialized()
		const tcTokenList = this.#createUint8List(msg.tcToken)
		try {
			this.#instance.handleIncomingSignalingReceipt?.(msg.payload, msg.peerJid, tcTokenList)
		} finally {
			tcTokenList?.delete?.()
		}
	}

	handleOnTransportMessage(data: Uint8Array, ip: string, port: number): void {
		this.#ensureInitialized()
		if (typeof this.#instance.handleOnMessageFromHeap === 'function') {
			const ptr = this.malloc(data.byteLength)
			if (!ptr) {
				return
			}

			try {
				const heapU8 = this.#instance.GROWABLE_HEAP_U8?.() ?? this.#instance.HEAPU8
				if (!heapU8) {
					return
				}

				heapU8.set(data, ptr)
				this.#instance.handleOnMessageFromHeap(ptr, data.byteLength, ip, port)
			} finally {
				this.free(ptr)
			}

			return
		}

		if (typeof this.#instance.handleOnMessage !== 'function') {
			return
		}

		const dataList = this.#createUint8List(data)
		try {
			this.#instance.handleOnMessage(dataList, ip, port)
		} finally {
			dataList?.delete?.()
		}
	}

	updateIceRtt(rttMs: number, relayIp: string, relayPort: number): void {
		this.#ensureInitialized()
		this.#instance.updateIceRtt?.(rttMs, relayIp, relayPort)
	}

	startScreenShare(): unknown {
		this.#ensureInitialized()
		return this.#instance.startScreenShare?.()
	}

	stopScreenShare(): unknown {
		this.#ensureInitialized()
		return this.#instance.stopScreenShare?.()
	}

	sendVideoFrame(
		frame: Uint8Array,
		width: number,
		height: number,
		fps: number,
		format = 1,
		orientation = 1,
		useDesktopCapture = false
	): boolean {
		if (!this.#jsWorkers.size || !frame?.byteLength || !width || !height) {
			return false
		}

		const timestamp = Date.now()
		for (const worker of this.#jsWorkers) {
			const copy = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer
			try {
				worker.postMessage(
					{
						type: 'jsWorkerCmd',
						jsWorkerCmd: 'pushRawVideoFrame',
						useDesktopCapture,
						frameBuffer: copy,
						width,
						height,
						fps,
						format,
						orientation,
						timestamp
					},
					[copy]
				)
			} catch {}
		}

		return true
	}

	releaseVideoFrameBuffer(): void {
		for (const worker of this.#jsWorkers) {
			try {
				worker.postMessage({
					type: 'jsWorkerCmd',
					jsWorkerCmd: 'releaseRawVideoFrameBuffer'
				})
			} catch {}
		}
	}

	sendAudioData(data: Float32Array, ptr: number): void {
		this.#ensureInitialized()
		if (!data || data.length === 0 || !ptr) {
			return
		}

		if (typeof this.#instance.onAudioDataFromJs !== 'function') {
			return
		}

		try {
			const heapF32 = this.#instance.GROWABLE_HEAP_F32?.()
			if (!heapF32) {
				return
			}

			const index = Math.floor(ptr / 4)
			if (index < 0 || index + data.length > heapF32.length) {
				return
			}

			heapF32.set(data, index)
			this.#instance.onAudioDataFromJs(ptr, data.length)
		} catch {}
	}

	malloc(size: number): number {
		this.#ensureInitialized()
		return this.#instance._malloc(size)
	}

	free(ptr: number): void {
		this.#ensureInitialized()
		this.#instance._free(ptr)
	}

	#ensureInitialized(): void {
		if (!this.#initialized || !this.#instance) {
			throw new Error('WasmEngine not initialized. Call initialize() first.')
		}
	}

	#makeStringList(arr: string[]): any {
		const list = new this.#instance.StringList()
		for (const v of arr) {
			list.push_back(v)
		}

		return list
	}

	#createUint8List(data?: Uint8Array | Buffer | null): any {
		if (!this.#instance?.Uint8List) {
			return null
		}

		const list = new this.#instance.Uint8List()
		if (data) {
			data.forEach(byte => list.push_back(byte))
		}

		return list
	}

	#startAudioPlaybackLoop(): void {
		if (!this.#config.audioPlaybackLoop) {
			return
		}

		if (this.#audioPlaybackLoopInterval) {
			return
		}

		this.#ensureInitialized()
		this.#isPlaybackActive = true
		if (typeof this.#instance.requestAudioDataFromWasmVoip !== 'function') {
			return
		}

		const framesPerChunk = 320
		const bufferSize = framesPerChunk * 4
		try {
			const _malloc = this.#instance._malloc ?? this.#instance.malloc
			if (!_malloc) {
				return
			}

			this.#audioPlaybackBuffer = _malloc(bufferSize)
		} catch {
			return
		}

		if (!this.#audioPlaybackBuffer || this.#audioPlaybackBuffer <= 0) {
			return
		}

		// Se captura en local: el estrechamiento de `this.#audioPlaybackBuffer`
		// no sobrevive dentro del callback del intervalo.
		const playbackBuffer = this.#audioPlaybackBuffer
		this.#audioPlaybackLoopInterval = setInterval(() => {
			if (!this.#isPlaybackActive || !this.#instance || !this.#initialized) {
				this.#stopAudioPlaybackLoop()
				return
			}

			try {
				this.#instance.requestAudioDataFromWasmVoip(playbackBuffer, bufferSize)
				const heapF32 = this.#instance.GROWABLE_HEAP_F32?.()
				if (!heapF32) {
					return
				}

				const index = Math.floor(playbackBuffer / 4)
				const numFloats = Math.floor(bufferSize / 4)
				if (index < 0 || index + numFloats > heapF32.length) {
					return
				}

				const audioData = new Float32Array(heapF32.buffer, heapF32.byteOffset + index * 4, numFloats)
				const hasNonZero = audioData.some(s => Math.abs(s) > 0.0001)
				if (hasNonZero) {
					this.#config.callbacks?.onAudioPlaybackData?.(audioData)
				}
			} catch {}
		}, 16)
	}

	#stopAudioPlaybackLoop(): void {
		this.#isPlaybackActive = false
		if (this.#audioPlaybackLoopInterval) {
			clearInterval(this.#audioPlaybackLoopInterval)
			this.#audioPlaybackLoopInterval = null
		}

		if (this.#audioPlaybackBuffer && this.#audioPlaybackBuffer > 0) {
			try {
				this.#instance?._free?.(this.#audioPlaybackBuffer)
			} catch {}

			this.#audioPlaybackBuffer = null
		}
	}

	#applyDefaultAbProps(): void {
		if (!this.#instance) {
			return
		}

		const setInt =
			typeof this.#instance.setABPropInt === 'function'
				? (k: string, v: number): void => {
						this.#instance.setABPropInt(k, v)
					}
				: null
		const setBool =
			typeof this.#instance.setABPropBool === 'function'
				? (k: string, v: boolean): void => {
						this.#instance.setABPropBool(k, v)
					}
				: null
		const setString =
			typeof this.#instance.setABPropString === 'function'
				? (k: string, v: string): void => {
						this.#instance.setABPropString(k, v)
					}
				: null
		if (!setInt && !setBool && !setString) {
			return
		}

		const opts = this.#config.options ?? {}
		const intProps: Record<string, number> = {
			heartbeat_interval_s: opts.heartbeatInterval ?? 30,
			lobby_timeout_min: opts.lobbyTimeout ?? 1,
			max_num_participants_for_ss: opts.maxParticipantsScreenShare ?? 32,
			max_group_size_for_long_ringtone: opts.maxGroupSizeLongRingtone ?? 32,
			app_exit_reason_version: 1,
			log_level: opts.logLevel ?? 3,
			calling_rust_migration_bitmap: 0,
			calling_rust_migration_incoming_stanza_bitmap: 0,
			default_endpoint_thread_poll_timeout: 0,
			aigc_version: 0,
			call_admin_version: 0,
			vid_stream_pause_resume_jb_reset_threshold_ms: 0,
			opus_max_bandwidth: 1103 // OPUS_BANDWIDTH_WIDEBAND
		}
		const boolProps: Record<string, boolean> = {
			enable_av_downgrade: false,
			enable_new_user_action_stanza_for_raise_hand_sender: false,
			enable_webcodec_video_encode: false,
			enable_init_bwe_for_group_call: false,
			enable_ring_for_gc_on_offer_expire: false,
			allow_reporting_call_replayer_id: false,
			enable_offer_v2_upgrade: false,
			enable_silent_offer: false,
			voice_ai_conversation_starter_latency_tracking: false,
			enable_waiting_room_logging: false,
			attach_transport_rtx: false,
			ignore_joinable_terminate_on_expired_offer: false,
			enable_passthrough_video_decoder: false
		}
		for (const [key, value] of Object.entries(intProps)) {
			if (setInt && Number.isFinite(value)) {
				try {
					setInt(key, value)
				} catch {}
			}
		}

		for (const [key, value] of Object.entries(boolProps)) {
			if (setBool) {
				try {
					setBool(key, value)
				} catch {}
			}
		}

		const overrideProps = parseJsonObjectEnv(CALL_WASM_AB_PROPS_JSON)
		for (const [key, value] of Object.entries(overrideProps)) {
			try {
				if (typeof value === 'boolean' && setBool) {
					setBool(key, value)
				} else if (typeof value === 'number' && setInt) {
					setInt(key, value)
				} else if (typeof value === 'string' && setString) {
					setString(key, value)
				}
			} catch {}
		}
	}

	#allocateUnusedWorker(): void {
		const workerScriptPath = resolveWorkerScriptPath()
		if (!fs.existsSync(workerScriptPath)) {
			return
		}

		try {
			const worker = new Worker(workerScriptPath, {
				stdout: true,
				stderr: true,
				workerData: {
					wasmPath: this.#config.wasmPath,
					wasmBinary: this.#config.wasmBinary,
					workerModulesCode: this.#workerModulesCode,
					loaderCode: this.#loaderCode,
					loaderModuleName: this.#config.loaderModuleName,
					resourcesPath: this.#config.resourcesPath,
					storageDir: this.#config.storageDir,
					enableLogs: this.#config.enableLogs
				} satisfies WorkerData
			})
			const port = new NodeWorkerMessagePort(worker, 'WAWebVoipWebWasmWorker', (callbackName, data) =>
				this.#notifyGlobalCallbackListeners(callbackName, data)
			)
			worker.stdout?.on('data', () => {}) // suppress noisy worker stdout
			worker.stderr?.on('data', filterWorkerStderr)
			this.#unusedWorkers.push(port)
		} catch {}
	}

	async #initPThreadPool(): Promise<void> {
		for (let i = 0; i < this.#pthreadPoolSize; i += 1) {
			this.#allocateUnusedWorker()
		}
	}

	#loadWasmModuleToWorker(worker: NodeWorkerMessagePort): Promise<void> {
		return new Promise(resolve => {
			const loadedHandler: MessageListener = msg => {
				if (msg?.cmd === 'loaded') {
					worker.removeMessageListener('cmd', loadedHandler)
					this.#workersLoadedCount += 1
					if (this.#workersLoadedCount >= this.#pthreadPoolSize && this.#removeRunDependencyCallback) {
						this.#removeRunDependencyCallback('loading-workers')
					}

					resolve()
				}
			}

			worker.addMessageListener('cmd', loadedHandler)
			worker.workerID = this.#nextWorkerID++
			worker.postMessage({
				cmd: 'load',
				type: 'cmd',
				wasmMemory: this.#wasmMemory,
				wasmModule: this.#wasmModule,
				workerID: worker.workerID,
				handlers: []
			})
		})
	}

	async #loadWasmModuleToAllWorkers(): Promise<void> {
		this.#workersLoadedCount = 0
		await Promise.all(this.#unusedWorkers.map(w => this.#loadWasmModuleToWorker(w)))
	}

	#registerGlobalCallbackListener(callbackName: string, handler: (data: any) => void): void {
		const key = `callback:${callbackName}`
		let set = this.#globalCallbackListeners.get(key)
		if (!set) {
			set = new Set()
			this.#globalCallbackListeners.set(key, set)
		}

		set.add(handler)
	}

	#notifyGlobalCallbackListeners(callbackName: string, data: any): void {
		const set = this.#globalCallbackListeners.get(`callback:${callbackName}`)
		if (!set) {
			return
		}

		for (const handler of set) {
			try {
				handler(data)
			} catch {}
		}
	}

	#registerGlobalCallbacks(): void {
		const callbacks = this.#config.callbacks ?? {}
		this.#registerGlobalCallbackListener('loggingCallback', data => {
			if (!this.#config.enableLogs) {
				return
			}

			const level = data?.level
			const msg = data?.message ?? ''
			const mapped = level === 1 ? 'error' : level === 2 ? 'warn' : level === 3 ? 'log' : 'debug'
			callbacks.onLog?.(mapped, msg)
		})
		if (callbacks.onAudioCaptureInit) {
			this.#registerGlobalCallbackListener('initCaptureDriverJS', data => {
				callbacks.onAudioCaptureInit?.({
					sampleRate: data?.sample_rate ?? data?.sampleRate,
					channels: data?.channels,
					bitsPerSample: data?.bits_per_sample ?? data?.bitsPerSample,
					framesPerChunk: data?.frames_per_chunk ?? data?.framesPerChunk
				})
			})
		}

		this.#registerGlobalCallbackListener('startVideoCaptureJS', data =>
			callbacks.onVideoCaptureStart?.(normalizeVideoCaptureConfig(data))
		)
		this.#registerGlobalCallbackListener('stopVideoCaptureJS', () => callbacks.onVideoCaptureStop?.())
		this.#registerGlobalCallbackListener('videoFrameConsumed', () => callbacks.onVideoFrameConsumed?.())
		this.#registerGlobalCallbackListener('startDesktopCaptureJS', data =>
			callbacks.onDesktopCaptureStart?.(normalizeVideoCaptureConfig(data))
		)
		this.#registerGlobalCallbackListener('stopDesktopCaptureJS', () => callbacks.onDesktopCaptureStop?.())
		this.#registerGlobalCallbackListener('startCaptureJS', () => callbacks.onAudioCaptureStart?.())
		this.#registerGlobalCallbackListener('stopCaptureJS', () => callbacks.onAudioCaptureStop?.())
		if (callbacks.onAudioPlaybackInit) {
			this.#registerGlobalCallbackListener('initPlaybackDriverJS', data => {
				callbacks.onAudioPlaybackInit?.({
					sampleRate: data?.sample_rate ?? data?.sampleRate,
					channels: data?.channels,
					bitsPerSample: data?.bits_per_sample ?? data?.bitsPerSample,
					framesPerChunk: data?.frames_per_chunk ?? data?.framesPerChunk
				})
			})
		}

		this.#registerGlobalCallbackListener('startPlaybackJS', () => {
			callbacks.onAudioPlaybackStart?.()
			this.#startAudioPlaybackLoop()
		})
		this.#registerGlobalCallbackListener('stopPlaybackJS', () => {
			this.#stopAudioPlaybackLoop()
			callbacks.onAudioPlaybackStop?.()
		})
		if (callbacks.onSignalingXmpp) {
			this.#registerGlobalCallbackListener('onSignalingXmpp', data => {
				const peerJid = data.peerJid ?? data.args?.peerJid
				const callId = data.callId ?? data.args?.callId
				let xmlPayload = data.xmlPayload ?? data.args?.xmlPayload
				if (Array.isArray(xmlPayload)) {
					xmlPayload = new Uint8Array(xmlPayload)
				} else if (
					xmlPayload &&
					typeof xmlPayload === 'object' &&
					!(xmlPayload instanceof Uint8Array) &&
					!Buffer.isBuffer(xmlPayload)
				) {
					xmlPayload = new Uint8Array(xmlPayload)
				}

				callbacks.onSignalingXmpp?.(peerJid, callId, xmlPayload)
			})
		}

		if (callbacks.onCallEvent) {
			this.#registerGlobalCallbackListener('onCallEvent', data => {
				callbacks.onCallEvent?.(data.eventType, data.eventDataJson)
			})
		}

		if (callbacks.sendDataToRelay) {
			this.#registerGlobalCallbackListener('sendDataToRelay', data => {
				let relayData = data.data ?? data.args?.data
				const ip = data.ip ?? data.args?.ip
				const portNum = data.port ?? data.args?.port
				if (relayData instanceof Uint8Array) {
					/* ok */
				} else if (Array.isArray(relayData)) {
					relayData = new Uint8Array(relayData)
				} else if (Buffer.isBuffer(relayData)) {
					relayData = new Uint8Array(relayData)
				} else if (relayData && typeof relayData === 'object' && relayData.buffer) {
					relayData = new Uint8Array(
						relayData.buffer,
						relayData.byteOffset ?? 0,
						relayData.byteLength ?? relayData.length
					)
				} else if (relayData instanceof ArrayBuffer) {
					relayData = new Uint8Array(relayData)
				} else {
					return 0
				}

				if (!ip || !portNum) {
					return 0
				}

				callbacks.sendDataToRelay?.(relayData, ip, portNum)
				return relayData.byteLength
			})
		}
	}

	#requireModule(name: string): any {
		const notifyCallbacks: NotifyCallbacks = (callbackName, data) =>
			this.#notifyGlobalCallbackListeners(callbackName, data)
		const EngineWorkerMessagePort = class extends NodeWorkerMessagePort {
			constructor(worker: Worker, portName: string) {
				super(worker, portName, notifyCallbacks)
			}
		}
		const preDefinedModules: Record<string, any> = {
			Promise,
			WAWebVoipWebWasmWorkerResource: {
				resourcePath: resolveWorkerScriptPath(),
				name: 'WAWebVoipWebWasmWorker'
			},
			WorkerBundleResource: {
				createDedicatedWebWorker: (resource: any) => {
					const scriptPath =
						resource?.resourcePath && fs.existsSync(resource.resourcePath)
							? resource.resourcePath
							: resolveWorkerScriptPath()
					const worker = new Worker(scriptPath, {
						stdout: true,
						stderr: true,
						workerData: {
							wasmPath: this.#config.wasmPath,
							wasmBinary: this.#config.wasmBinary,
							workerModulesCode: this.#workerModulesCode,
							loaderCode: this.#loaderCode,
							loaderModuleName: this.#config.loaderModuleName,
							resourcesPath: this.#config.resourcesPath,
							storageDir: this.#config.storageDir,
							enableLogs: this.#config.enableLogs
						} satisfies WorkerData
					})
					worker.stdout?.on('data', () => {})
					worker.stderr?.on('data', filterWorkerStderr)
					this.#jsWorkers.add(worker)
					worker.on('exit', () => this.#jsWorkers.delete(worker))
					return worker
				}
			},
			WorkerClient: { init: () => {} },
			WorkerMessagePort: {
				WorkerMessagePort: EngineWorkerMessagePort,
				CastWorkerMessagePort: (w: unknown) => w,
				WorkerSyncedMessagePort: EngineWorkerMessagePort
			},
			bx: Object.assign((id: unknown) => String(id), { getURL: () => '' }),
			HasteSupportData: { handle: () => {} },
			ServiceWorkerDynamicModules: { handle: () => {} },
			WhatsAppWebServiceWorker: { default: true },
			WAWebLogger: { initializeWAWebLogger: () => {} },
			WAWebSw: { initHandlers: () => {} },
			WAWebWamRuntimeProvider: { setWamRuntime: () => {} },
			WAWebWamWorkerInterface: { commit: () => {}, set: () => {} },
			ServerJSDefine: { handleDefine: () => {} },
			ix: { add: () => {} },
			MetaConfigMap: { add: () => {} },
			QPLHasteSupportDataStorage: {
				default: { add: () => {}, get: () => null }
			},
			getFalcoLogPolicy_DO_NOT_USE: { add: () => {} },
			gkx: { add: () => {} },
			justknobx: { add: () => {} },
			qex: { add: () => {} }
		}
		if (preDefinedModules[name]) {
			return preDefinedModules[name]
		}

		const mod = this.#moduleRegistry.get(name)
		if (!mod) {
			return {}
		}

		if (mod.exports !== undefined) {
			return mod.exports
		}

		const requireFn = (dep: string): any => this.#requireModule(dep)
		const normalizeModuleResult = (value: any): any => {
			if (value && typeof value === 'object' && 'exports' in value && Object.keys(value).length === 1) {
				return value.exports
			}

			return value
		}

		const importDefaultFn = (dep: string): any => {
			const v = requireFn(dep)
			return v?.__esModule ? v.default : v
		}

		const importAllFn = (dep: string): any => {
			const v = requireFn(dep)
			if (v === null || v === undefined) {
				return { default: v }
			}

			if (v.__esModule) {
				return v
			}

			if (typeof v !== 'object' && typeof v !== 'function') {
				return { default: v }
			}

			const ns: Record<string, any> = {}
			for (const key of Object.keys(v)) {
				ns[key] = v[key]
			}

			ns.default = v
			return ns
		}

		const tryMetro = (): any => {
			const module = { exports: {} }
			mod.factory(this.#vmContext ?? globalThis, requireFn, importDefaultFn, importAllFn, null, module, module.exports)
			return normalizeModuleResult(module.exports)
		}

		const tryLegacy = (): any => {
			const exports: Record<string, any> = {}
			const module = { exports }
			const resolvedDeps = mod.deps.map((dep: string) => requireFn(dep))
			mod.factory(this.#vmContext ?? globalThis, requireFn, requireFn, requireFn, module, exports, ...resolvedDeps)
			return normalizeModuleResult(module.exports)
		}

		let result: any = {}
		let metroError: unknown = null
		try {
			result = tryMetro()
		} catch (e) {
			metroError = e
		}

		if (
			(metroError !== null && metroError !== undefined) ||
			(result && typeof result === 'object' && Object.keys(result).length === 0)
		) {
			try {
				const legacyResult = tryLegacy()
				if (typeof legacyResult === 'function' || (legacyResult && Object.keys(legacyResult).length > 0)) {
					result = legacyResult
				}
			} catch {}
		}

		mod.exports = result
		return result
	}

	#createVMContext(memory: WebAssembly.Memory): vm.Context {
		const callbacks = this.#config.callbacks ?? {}
		const wasmCallbacks: Record<string, any> = {
			onVoipReady: () => {
				this.#voipReadyResolver?.()
				callbacks.onVoipReady?.()
			},
			onSignalingXmpp: (data: any) => callbacks.onSignalingXmpp?.(data?.peerJid, data?.callId, data?.xmlPayload),
			onCallEvent: (data: any) => callbacks.onCallEvent?.(data?.eventType, data?.eventDataJson),
			sendDataToRelay: (data: any) => callbacks.sendDataToRelay?.(data?.data, data?.ip, data?.port),
			loggingCallback: (data: any) => {
				if (!this.#config.enableLogs) {
					return
				}

				const level = data?.level
				const msg = data?.message ?? ''
				const mapped = level === 1 ? 'error' : level === 2 ? 'warn' : level === 3 ? 'log' : 'debug'
				callbacks.onLog?.(mapped, msg)
			},
			initCaptureDriverJS: (data: any) => {
				callbacks.onAudioCaptureInit?.({
					sampleRate: data?.sample_rate,
					channels: data?.channels,
					bitsPerSample: data?.bits_per_sample,
					framesPerChunk: data?.frames_per_chunk
				})
				return 0
			},
			startCaptureJS: () => {
				callbacks.onAudioCaptureStart?.()
				return 0
			},
			stopCaptureJS: () => {
				callbacks.onAudioCaptureStop?.()
				return 0
			},
			initPlaybackDriverJS: (data: any) => {
				callbacks.onAudioPlaybackInit?.({
					sampleRate: data?.sample_rate,
					channels: data?.channels,
					bitsPerSample: data?.bits_per_sample,
					framesPerChunk: data?.frames_per_chunk
				})
				return 0
			},
			startPlaybackJS: () => {
				callbacks.onAudioPlaybackStart?.()
				this.#startAudioPlaybackLoop()
				return 0
			},
			stopPlaybackJS: () => {
				this.#stopAudioPlaybackLoop()
				callbacks.onAudioPlaybackStop?.()
				return 0
			},
			startVideoCaptureJS: (data: any) => {
				callbacks.onVideoCaptureStart?.(normalizeVideoCaptureConfig(data))
				return 0
			},
			stopVideoCaptureJS: () => {
				callbacks.onVideoCaptureStop?.()
				return 0
			},
			startDesktopCaptureJS: (data: any) => {
				callbacks.onDesktopCaptureStart?.(normalizeVideoCaptureConfig(data))
				return 0
			},
			stopDesktopCaptureJS: () => {
				callbacks.onDesktopCaptureStop?.()
				return 0
			},
			dataChannelStateCallback: () => 0,
			getBrowserAudioProcessingStatus: () => 7,
			getBweModelPath: () => null,
			videoFrameConsumed: () => {
				callbacks.onVideoFrameConsumed?.()
				return 0
			},
			cryptoHkdfExtractWithSaltAndExpand: (data: any) => {
				const key = toByteArray(data?.key_)
				const salt = data?.salt_ ? toByteArray(data.salt_) : new Uint8Array(0)
				const info = toByteArray(data?.info_)
				const length = data?.length ?? 32
				return callbacks.cryptoHkdf?.(key, salt, info, length) ?? new Uint8Array(length)
			},
			hmacSha256KeyGenerator: (data: any) => {
				const hmacData = new Uint8Array(data?.data_ ?? [])
				const hmacKey = new Uint8Array(data?.key_ ?? [])
				return callbacks.hmacSha256?.(hmacData, hmacKey) ?? new Uint8Array(32)
			},
			isParticipantKnownContact: () => true,
			getPersistentDirectoryPath: () => {
				const dir = this.#config.storageDir
				try {
					if (!fs.existsSync(dir)) {
						fs.mkdirSync(dir, { recursive: true })
					}
				} catch {}

				return dir
			}
		}
		const __d = (name: string, deps: any, factory: any): void => {
			this.#moduleRegistry.set(name, { deps, factory, exports: undefined })
		}

		const babelHelpers: Record<string, any> = {
			extends: Object.assign,
			inheritsLoose: (sub: any, sup: any) => {
				sub.prototype = Object.create(sup.prototype)
				sub.prototype.constructor = sub
				sub.__proto__ = sup
			},
			objectWithoutPropertiesLoose: (source: any, excluded: string[]) => {
				if (source === null || source === undefined) {
					return {}
				}

				const target: Record<string, any> = {}
				for (const key of Object.keys(source)) {
					if (excluded.indexOf(key) >= 0) {
						continue
					}

					target[key] = source[key]
				}

				return target
			},
			taggedTemplateLiteralLoose: (strings: any, raw: any) => {
				if (!raw) {
					raw = strings.slice(0)
				}

				strings.raw = raw
				return strings
			},
			wrapNativeSuper: (Class: any) => Class
		}
		const addRunDependency = (dep: string): void => {
			if (dep === 'loading-workers' && this.#workersLoadedCount >= this.#pthreadPoolSize) {
				setImmediate(() => this.#removeRunDependencyCallback?.(dep))
			}
		}

		const removeRunDependency = (_dep: string): void => {
			void _dep
		}

		this.#removeRunDependencyCallback = removeRunDependency
		const webCrypto = {
			getRandomValues: (arr: ArrayBufferView): ArrayBufferView => {
				if (!arr || !ArrayBuffer.isView(arr)) {
					throw new TypeError('crypto.getRandomValues expects a TypedArray')
				}

				const bytes = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength)
				randomFillSync(bytes)
				return arr
			}
		}
		const selfObj: Record<string, any> = {
			__swData: { dynamic_data: { hsdp: {}, dynamic_modules: [] } },
			WhatsAppVoipWasmCallbacks: wasmCallbacks,
			WhatsAppVoipWasmWorkerCompatibleCallbacks: wasmCallbacks,
			crypto: webCrypto
		}
		selfObj.self = selfObj
		selfObj.window = selfObj
		selfObj.globalThis = selfObj
		// Sin escribir callbacks en globalThis: con varios motores
		// (pool) el último pisaba los del primero. Cada motor los
		// lleva en su contexto vm (selfObj/context de abajo).

		const context = vm.createContext({
			self: selfObj,
			globalThis: selfObj,
			global: selfObj,
			window: selfObj,
			console,
			setTimeout,
			setInterval,
			clearTimeout,
			clearInterval,
			queueMicrotask,
			performance,
			babelHelpers,
			__d,
			require: (name: string): any => this.#requireModule(name),
			addRunDependency,
			removeRunDependency,
			WebAssembly,
			SharedArrayBuffer,
			Atomics: this.#createAtomicsWrapper(memory),
			Int8Array,
			Uint8Array,
			Int16Array,
			Uint16Array,
			Int32Array,
			Uint32Array,
			Float32Array,
			Float64Array,
			BigInt64Array,
			BigUint64Array,
			ArrayBuffer,
			DataView,
			Error,
			TypeError,
			RangeError,
			Promise,
			Map,
			Set,
			WeakMap,
			WeakSet,
			Symbol,
			Object,
			Array,
			String,
			Number,
			Boolean,
			Math,
			Date,
			JSON,
			RegExp,
			Function,
			Proxy,
			Reflect,
			crypto: webCrypto,
			WhatsAppVoipWasmCallbacks: wasmCallbacks,
			WhatsAppVoipWasmWorkerCompatibleCallbacks: wasmCallbacks,
			navigator: {
				userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
				hardwareConcurrency: 4
			},
			process: undefined,
			document: { currentScript: null },
			location: { href: 'file:///wasm' },
			Worker: class {
				constructor() {}
				postMessage(): void {}
				terminate(): void {}
				addEventListener(): void {}
			},
			fetch: async (): Promise<never> => {
				throw new Error('fetch not supported')
			},
			XMLHttpRequest: class {
				open(): void {}
				send(): void {}
				setRequestHeader(): void {}
			},
			Blob: class {
				constructor() {}
			},
			URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
			Image: class {
				src = ''
				onload: unknown = null
				onerror: unknown = null
			},
			Audio: class {
				src = ''
				addEventListener(): void {}
			},
			__NODE_PTHREAD: {
				getUnusedWorker: (): NodeWorkerMessagePort | null => {
					if (this.#unusedWorkers.length === 0) {
						return null
					}

					const worker = this.#unusedWorkers.pop() as NodeWorkerMessagePort
					this.#runningWorkers.push(worker)
					return worker
				},
				returnWorkerToPool: (worker: NodeWorkerMessagePort): void => {
					const idx = this.#runningWorkers.indexOf(worker)
					if (idx >= 0) {
						this.#runningWorkers.splice(idx, 1)
						this.#unusedWorkers.push(worker)
					}
				},
				spawnThread: (params: any): number => {
					const worker = this.#unusedWorkers.pop()
					if (!worker) {
						return 6
					}

					this.#runningWorkers.push(worker)
					this.#pthreads[params.pthread_ptr] = worker
					worker.pthread_ptr = params.pthread_ptr
					const pthreadTable = this.#instance?.PThread?.pthreads
					if (pthreadTable) {
						pthreadTable[params.pthread_ptr] = worker
					}

					worker.postMessage({
						cmd: 'run',
						start_routine: params.startRoutine,
						arg: params.arg,
						pthread_ptr: params.pthread_ptr
					})
					return 0
				},
				unusedWorkersCount: (): number => this.#unusedWorkers.length,
				runningWorkersCount: (): number => this.#runningWorkers.length
			},
			__IS_NODE_PTHREAD_ENV: true
		})
		context.self = context
		context.globalThis = context
		context.global = context
		context.window = context
		return context
	}

	#createAtomicsWrapper(_memory: WebAssembly.Memory): Record<string, any> {
		void _memory
		const atomicsWrapper: Record<string, any> = {
			add: Atomics.add.bind(Atomics),
			and: Atomics.and.bind(Atomics),
			compareExchange: Atomics.compareExchange.bind(Atomics),
			exchange: Atomics.exchange.bind(Atomics),
			isLockFree: Atomics.isLockFree.bind(Atomics),
			load: Atomics.load.bind(Atomics),
			or: Atomics.or.bind(Atomics),
			store: Atomics.store.bind(Atomics),
			sub: Atomics.sub.bind(Atomics),
			xor: Atomics.xor.bind(Atomics),
			notify: (typedArray: Int32Array, index: number, count?: number) => {
				try {
					return Atomics.notify(typedArray, index, count)
				} catch (e: any) {
					if (e?.message?.includes('futex_wake') || e?.message?.includes('main_browser_thread')) {
						return 0
					}

					throw e
				}
			},
			waitAsync:
				'waitAsync' in Atomics
					? (Atomics as any).waitAsync.bind(Atomics)
					: () => ({ async: true, value: Promise.resolve('ok') }),
			wait: (typedArray: Int32Array, index: number, value: number, timeout?: number) => {
				const currentValue = Atomics.load(typedArray, index)
				if (currentValue !== value) {
					return 'not-equal'
				}

				if (timeout !== undefined && timeout <= 0) {
					return 'timed-out'
				}

				return 'timed-out'
			},
			[Symbol.toStringTag]: 'Atomics'
		}
		return atomicsWrapper
	}
}

export default WasmEngine
