/**
 * src/Voip/worker-bootstrap.ts
 *
 * Bootstrap del worker (`worker_threads`) que corre el WASM de VoIP: simula
 * el entorno de navegador que espera el loader de WhatsApp Web (`self`,
 * `window`, `location`, `importScripts`, `postMessage`, registro de
 * módulos `__d`/`__r`) y arranca el motor en modo pthread.
 *
 * Portado a TypeScript desde Elaina (`src/Voip/worker-bootstrap.js`, MIT).
 * El stack VoIP se atribuye en el NOTICE.md de Elaina al proyecto
 * `baileys-caller` de ShellTear, portado a ESM.
 *
 * RIESGOS (heredados del origen, anotados a propósito):
 * - `eval(code)` en el shim de `importScripts`: el código evaluado se lee
 *   de ARCHIVOS LOCALES (`fs.readFileSync` de los bundles vendored
 *   `loader.js` / `worker-modules.js`), nunca de la red. Es un `eval`
 *   real y debe tenerse en cuenta; si los bundles se verifican por hash
 *   (ver informe del lote), el contenido evaluado es el declarado.
 * - Este archivo corre como worker (`new Worker(...)` desde
 *   `wasm-engine.ts`); tras el build debe quedar como
 *   `lib/Voip/worker-bootstrap.js` junto a `wasm-engine.js`.
 * - `hideNodeEnv`/`restoreNodeEnv` ocultan `process`/`require` globales
 *   mientras corre el loader, para que el código del bundle no vea Node.
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as vm from 'node:vm'
import type { TransferListItem } from 'node:worker_threads'
import * as workerThreads from 'node:worker_threads'
import type { WorkerData } from './wasm-engine.js'

const { parentPort, workerData } = workerThreads

const workerFile = fileURLToPath(import.meta.url)
const workerDir = path.dirname(workerFile)
const _require = createRequire(import.meta.url)
const typedWorkerData = workerData as WorkerData | undefined

/** Acceso a los globales que este bootstrap reescribe (ver cabecera). */
const nodeGlobal = globalThis as unknown as Record<string, any>

if (typeof process === 'undefined') {
	nodeGlobal.process = {
		cwd: () => workerDir || '.',
		env: {},
		platform: 'linux',
		version: 'v18.0.0',
		versions: {},
		nextTick: (fn: (...args: any[]) => void, ...args: any[]) => setImmediate(fn, ...args),
		exit: (code: number) => {
			throw new Error(`Process exit: ${code}`)
		},
		on: () => {},
		off: () => {},
		once: () => {},
		emit: () => {}
	}
} else if (!process.cwd) {
	process.cwd = () => workerDir || '.'
}

nodeGlobal.babelHelpers = {
	extends: function (target: Record<string, any>) {
		for (let i = 1; i < arguments.length; i++) {
			const source = arguments[i]
			if (source !== null && source !== undefined) {
				for (const key in source) {
					if (Object.prototype.hasOwnProperty.call(source, key)) {
						target[key] = source[key]
					}
				}
			}
		}

		return target
	},
	inheritsLoose: function (subClass: any, superClass: any) {
		subClass.prototype = Object.create(superClass.prototype)
		subClass.prototype.constructor = subClass
		subClass.__proto__ = superClass
	},
	taggedTemplateLiteralLoose: function (strings: any, raw: any) {
		if (!raw) {
			raw = strings.slice(0)
		}

		strings.raw = raw
		return strings
	},
	asyncToGenerator: function (fn: (...args: any[]) => Generator) {
		return function (this: unknown) {
			const self = this
			const args = Array.from(arguments)
			return new Promise((resolve, reject) => {
				const gen = fn.apply(self, args)
				function step(key: 'next' | 'throw', arg: unknown) {
					try {
						const info = gen[key](arg as never)
						const value = info.value
						if (info.done) {
							resolve(value)
						} else {
							Promise.resolve(value).then(
								val => {
									step('next', val)
								},
								err => {
									step('throw', err)
								}
							)
						}
					} catch (error) {
						reject(error)
					}
				}

				step('next', undefined)
			})
		}
	},
	createClass: function (Constructor: any, protoProps: any, staticProps: any) {
		if (protoProps) {
			for (let i = 0; i < protoProps.length; i++) {
				const descriptor = protoProps[i]
				descriptor.enumerable = descriptor.enumerable || false
				descriptor.configurable = true
				if ('value' in descriptor) {
					descriptor.writable = true
				}

				Object.defineProperty(Constructor.prototype, descriptor.key, descriptor)
			}
		}

		if (staticProps) {
			for (let j = 0; j < staticProps.length; j++) {
				const staticDescriptor = staticProps[j]
				staticDescriptor.enumerable = staticDescriptor.enumerable || false
				staticDescriptor.configurable = true
				if ('value' in staticDescriptor) {
					staticDescriptor.writable = true
				}

				Object.defineProperty(Constructor, staticDescriptor.key, staticDescriptor)
			}
		}

		return Constructor
	},
	classCallCheck: function (instance: unknown, Constructor: new (...args: any[]) => unknown) {
		if (!(instance instanceof Constructor)) {
			throw new TypeError('Cannot call a class as a function')
		}
	},
	defineProperty: function (obj: Record<string, any>, key: string, value: unknown) {
		if (key in obj) {
			Object.defineProperty(obj, key, {
				value: value,
				enumerable: true,
				configurable: true,
				writable: true
			})
		} else {
			obj[key] = value
		}

		return obj
	},
	objectSpread: function (target: Record<string, any>) {
		for (let i = 1; i < arguments.length; i++) {
			const source = arguments[i] !== null && arguments[i] !== undefined ? arguments[i] : {}
			let ownKeys: Array<string | symbol> = Object.keys(source)
			if (typeof Object.getOwnPropertySymbols === 'function') {
				ownKeys = ownKeys.concat(
					Object.getOwnPropertySymbols(source).filter(sym => {
						return Object.getOwnPropertyDescriptor(source, sym)?.enumerable
					})
				)
			}

			ownKeys.forEach(key => {
				target[key as string] = source[key as string]
			})
		}

		return target
	},
	objectSpread2: function (target: Record<string, any>) {
		for (let i = 1; i < arguments.length; i++) {
			const source = arguments[i] !== null && arguments[i] !== undefined ? arguments[i] : {}
			if (i % 2) {
				Object.keys(source).forEach(key => {
					target[key] = source[key]
				})
			} else if (Object.getOwnPropertyDescriptors) {
				Object.defineProperties(target, Object.getOwnPropertyDescriptors(source))
			} else {
				Object.keys(source).forEach(key => {
					Object.defineProperty(target, key, Object.getOwnPropertyDescriptor(source, key) as PropertyDescriptor)
				})
			}
		}

		return target
	},
	wrapNativeSuper: function (Class: any) {
		const _cache = typeof Map === 'function' ? new Map() : undefined
		function Wrapper(this: unknown) {
			return _construct(Class, arguments, _getPrototypeOf(this).constructor)
		}

		function _construct(Parent: any, args: IArguments, Class: any) {
			if (typeof Reflect !== 'undefined' && Reflect.construct) {
				return Reflect.construct(Parent, args, Class)
			}

			const instance = new Parent(...Array.from(args as unknown as any[]))
			if (Class) {
				Object.setPrototypeOf(instance, Class.prototype)
			}

			return instance
		}

		function _getPrototypeOf(o: any): any {
			// El original de Elaina devuelve el getter sin llamarlo; se
			// conserva tal cual (el `o` solo existe por la firma de Babel).
			void o

			return (
				Object.getPrototypeOf ||
				function (o: any) {
					return o.__proto__
				}
			)
		}

		if (typeof Class !== 'function') {
			return Class
		}

		if (_cache) {
			if (_cache.has(Class)) {
				return _cache.get(Class)
			}

			_cache.set(Class, Wrapper)
		}

		Wrapper.prototype = Object.create(Class.prototype, {
			constructor: {
				value: Wrapper,
				enumerable: false,
				writable: true,
				configurable: true
			}
		})
		return Object.setPrototypeOf(Wrapper, Class)
	},
	isNativeFunction: function (fn: (...args: any[]) => unknown) {
		return Function.toString.call(fn).indexOf('[native code]') !== -1
	},
	getPrototypeOf: function (o: any) {
		return Object.getPrototypeOf ? Object.getPrototypeOf(o) : o.__proto__
	},
	setPrototypeOf: function (o: any, p: any) {
		return Object.setPrototypeOf ? Object.setPrototypeOf(o, p) : ((o.__proto__ = p), o)
	},
	assertThisInitialized: function (self: unknown) {
		if (self === undefined) {
			throw new ReferenceError("this hasn't been initialised - super() hasn't been called")
		}

		return self
	},
	possibleConstructorReturn: function (self: unknown, call: unknown) {
		if (call && (typeof call === 'object' || typeof call === 'function')) {
			return call
		}

		return nodeGlobal.babelHelpers.assertThisInitialized(self)
	},
	inherits: function (subClass: any, superClass: any) {
		if (typeof superClass !== 'function' && superClass !== null) {
			throw new TypeError('Super expression must either be null or a function')
		}

		// eslint-disable-next-line @typescript-eslint/prefer-optional-chain -- `superClass?.prototype` sería `undefined` con `superClass === null` y `Object.create(undefined)` rompe; con `null` crea el objeto sin prototipo (ayuda de herencia de Babel, conservada tal cual).
		subClass.prototype = Object.create(superClass && superClass.prototype, {
			constructor: { value: subClass, writable: true, configurable: true }
		})
		if (superClass) {
			Object.setPrototypeOf(subClass, superClass)
		}
	},
	construct: function (Parent: any, args: IArguments, Class: any) {
		if (typeof Reflect !== 'undefined' && Reflect.construct) {
			return Reflect.construct(Parent, args, Class)
		}

		const instance = new Parent(...Array.from(args as unknown as any[]))
		if (Class) {
			Object.setPrototypeOf(instance, Class.prototype)
		}

		return instance
	},
	isNativeReflectConstruct: function () {
		if (typeof Reflect === 'undefined' || !Reflect.construct) {
			return false
		}

		try {
			Boolean.prototype.valueOf.call(Reflect.construct(Boolean, [], () => {}))
			return true
		} catch (e) {
			return false
		}
	}
}

if (typeof nodeGlobal.require === 'undefined') {
	nodeGlobal.require = _require
}

const _originalProcess = nodeGlobal.process
const _originalRequire = nodeGlobal.require

const hideNodeEnv = (): void => {
	try {
		delete nodeGlobal.process
	} catch (e) {
		nodeGlobal.process = undefined
	}

	try {
		delete nodeGlobal.require
	} catch (e) {
		nodeGlobal.require = undefined
	}
}

const restoreNodeEnv = (): void => {
	nodeGlobal.process = _originalProcess
	nodeGlobal.require = _originalRequire
}

const __modules: Record<string, { exports: any }> = {}
const __moduleFactories: Record<string, { factory: any; deps: string[]; flags?: unknown }> = {}

nodeGlobal.__d = function (name: string, deps: any, factory: any, flags?: unknown) {
	if (typeof deps === 'function') {
		factory = deps
		deps = []
	}

	__moduleFactories[name] = { factory, deps, flags }
}

const importDefaultModule = (name: string): any => {
	const value = nodeGlobal.__r(name)
	return value?.__esModule ? value.default : value
}

const importAllModule = (name: string): any => {
	const value = nodeGlobal.__r(name)
	if (value === null || value === undefined) {
		return { default: value }
	}

	if (value.__esModule) {
		return value
	}

	if (typeof value !== 'object' && typeof value !== 'function') {
		return { default: value }
	}

	const namespace: Record<string, any> = {}
	for (const key of Object.keys(value)) {
		namespace[key] = value[key]
	}

	namespace.default = value
	return namespace
}

nodeGlobal.__r = function (name: string): any {
	if (__modules[name]) {
		return __modules[name].exports
	}

	const moduleFactory = __moduleFactories[name]
	if (!moduleFactory) {
		throw new Error(`Module "${name}" not found`)
	}

	const module = { exports: {} }
	__modules[name] = module
	try {
		moduleFactory.factory(
			nodeGlobal,
			nodeGlobal.__r,
			importDefaultModule,
			importAllModule,
			null,
			module,
			module.exports
		)
	} catch (e) {
		delete __modules[name]
		throw e
	}

	return module.exports
}

__modules['Promise'] = { exports: Promise }
const bxFunc: any = (id: unknown) => {
	return id
}

bxFunc.getURL = function (_id: unknown, _opts?: unknown): string {
	void _id
	void _opts
	return ''
}

__modules['bx'] = { exports: bxFunc }
__modules['WorkerBundleResource'] = {
	exports: {
		createDedicatedWebWorker: function (): null {
			return null
		}
	}
}
__modules['WorkerClient'] = { exports: { init: function () {} } }
__modules['WorkerMessagePort'] = {
	exports: { WorkerSyncedMessagePort: function () {} }
}
__modules['WAWebVoipWebWasmWorkerResource'] = { exports: {} }

if (typeof self === 'undefined') {
	nodeGlobal.self = nodeGlobal
}

nodeGlobal.self = nodeGlobal
if (typeof nodeGlobal.window === 'undefined') {
	nodeGlobal.window = nodeGlobal
}

/**
 * Shim de `importScripts`: lee el código de archivos locales y lo evalúa.
 * Ver el aviso de riesgo en la cabecera de este archivo.
 */
nodeGlobal.importScripts = function (...urls: string[]) {
	for (const url of urls) {
		try {
			const code = fs.readFileSync(url, 'utf8')
			// Riesgo anotado en la cabecera: eval solo sobre archivos locales.
			eval(code)
		} catch (e) {}
	}
}

if (typeof nodeGlobal.location === 'undefined') {
	nodeGlobal.location = {
		href: workerFile,
		origin: 'file://',
		protocol: 'file:',
		host: '',
		hostname: '',
		port: '',
		pathname: workerFile,
		search: '',
		hash: ''
	}
}

nodeGlobal.postMessage = function (data: any, transfer?: TransferListItem[]) {
	if (parentPort) {
		parentPort.postMessage(data, transfer)
	}
}

const messageListeners: Array<(ev: any) => void> = []

nodeGlobal.addEventListener = function (type: string, handler: (ev: any) => void) {
	if (type === 'message') {
		messageListeners.push(handler)
		if (parentPort) {
			parentPort.on('message', (data: any) => {
				handler({ data })
			})
		}
	}
}

class SimpleHook {
	listeners: Array<(data: any) => void> = []

	add(fn: (data: any) => void): (data: any) => void {
		this.listeners.push(fn)
		return fn
	}

	remove(fn: (data: any) => void): boolean {
		const idx = this.listeners.indexOf(fn)
		if (idx >= 0) {
			this.listeners.splice(idx, 1)
			return true
		}

		return false
	}

	clear(): void {
		this.listeners = []
	}

	call(data: any): void {
		for (const fn of this.listeners) {
			try {
				fn(data)
			} catch {}
		}
	}
}

class WorkerSyncedMessagePort {
	$1: Record<string, SimpleHook> = {}
	onUnhandledMessage = new SimpleHook()
	onMessage = new SimpleHook()
	onPostMessage = new SimpleHook()
	onError = new SimpleHook()
	$2: any
	name: string

	constructor(port: any, name: string) {
		this.$2 = port
		this.name = name
		if (parentPort) {
			parentPort.on('message', (data: any) => {
				this.onMessageHandler(data)
			})
		}
	}

	onMessageHandler(data: any): void {
		try {
			this.onMessage.call(data)
			let handled = false
			const dispatch = (key: string): void => {
				if (!key) {
					return
				}

				const hook = this.$1[key]
				if (hook) {
					handled = true
					hook.call(data)
				}
			}

			dispatch(data.type)
			if (data.cmd !== data.type) {
				dispatch(data.cmd)
			}

			if (!handled) {
				this.onUnhandledMessage.call(data)
			}
		} catch (e) {
			this.onError.call(e)
		}
	}

	postMessage(data: any, transfer?: TransferListItem[]): void {
		this.onPostMessage.call(data)
		if (parentPort) {
			if (transfer) {
				parentPort.postMessage(data, transfer)
			} else {
				parentPort.postMessage(data)
			}
		}
	}

	addMessageListener(type: string, fn: (data: any) => void): (data: any) => void {
		let hook = this.$1[type]
		if (!hook) {
			hook = new SimpleHook()
			this.$1[type] = hook
		}

		return hook.add(fn)
	}

	removeMessageListener(type: string, fn: (data: any) => void): boolean {
		const hook = this.$1[type]
		return !!hook && hook.remove(fn)
	}

	removeAllMessageListeners(type: string): void {
		const hook = this.$1[type]
		if (hook) {
			hook.clear()
		}
	}
}

const WABinary: any = {
	Binary: {
		build: function (data: any) {
			return {
				readByteArrayView: function (): Uint8Array {
					if (data instanceof Uint8Array) {
						return data
					}

					if (typeof data === 'string') {
						return new TextEncoder().encode(data)
					}

					if (Array.isArray(data)) {
						return new Uint8Array(data)
					}

					if (Buffer.isBuffer(data)) {
						return new Uint8Array(data)
					}

					if (data instanceof ArrayBuffer) {
						return new Uint8Array(data)
					}

					if (ArrayBuffer.isView(data)) {
						return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
					}

					if (typeof data === 'object' && data !== null && typeof data.length === 'number') {
						const arr = new Uint8Array(data.length)
						for (let i = 0; i < data.length; i++) {
							arr[i] = data[i] || 0
						}

						return arr
					}

					return new Uint8Array(0)
				}
			}
		}
	}
}

const WACryptoHkdfSync: any = {
	hkdf: function (key: Uint8Array, salt: Uint8Array | undefined, info: Uint8Array | undefined, length: number) {
		const prk = crypto
			.createHmac('sha256', salt || Buffer.alloc(32))
			.update(key)
			.digest()
		const n = Math.ceil(length / 32)
		const okm = Buffer.alloc(n * 32)
		let prev: Buffer = Buffer.alloc(0)
		for (let i = 0; i < n; i++) {
			prev = crypto
				.createHmac('sha256', prk)
				.update(Buffer.concat([prev, info || Buffer.alloc(0), Buffer.from([i + 1])]))
				.digest()
			prev.copy(okm, i * 32)
		}

		return new Uint8Array(okm.slice(0, length))
	}
}

class Sha256HMacBuilder {
	hmac: crypto.Hmac

	constructor(key: Uint8Array) {
		this.hmac = crypto.createHmac('sha256', key)
	}

	update(data: Uint8Array): this {
		this.hmac.update(data)
		return this
	}

	finish(): Uint8Array {
		return new Uint8Array(this.hmac.digest())
	}
}

const WAWebVoipPersistentFS: any = {
	getVoipPersistentDirectoryPath: function (): string {
		return typedWorkerData?.storageDir || path.join(os.tmpdir(), 'elaina-voip')
	},
	initPersistentFS: async function (_module: unknown): Promise<void> {
		void _module
		return Promise.resolve()
	}
}

let WAWebVoipJsWorkerMessageHandler: any = {
	handleJsWorkerMessage: function () {}
}

const getPreferredLoaderModuleNames = (): string[] => {
	return [
		typedWorkerData?.loaderModuleName,
		'WAWebVoipWebWasmLoader',
		'WAWebVoipWebWasmLoader.worker',
		'WAWebVoipWebWasmLoader_ProdLab_internal.worker',
		'WAWebVoipWebWasmLoader_ProdLabvideo_internal.worker'
	].filter((value, index, array): value is string => !!value && array.indexOf(value) === index)
}

const resolveLoaderModule = (): ((...args: any[]) => any) | null => {
	for (const moduleName of getPreferredLoaderModuleNames()) {
		try {
			const loaderModule = nodeGlobal.__r(moduleName)
			const resolved = loaderModule?.default ?? loaderModule
			if (typeof resolved === 'function') {
				return resolved
			}
		} catch (e) {}
	}

	return null
}

const nullthrows = (value: any): any => {
	if (value === null || value === undefined) {
		throw new Error('Got unexpected null or undefined')
	}

	return value
}

const asyncToGeneratorRuntime = {
	asyncToGenerator: function (fn: (...args: any[]) => Generator) {
		return function (this: unknown, ...args: any[]) {
			const gen = fn.apply(this, args)
			return new Promise((resolve, reject) => {
				function step(key: 'next' | 'throw', arg: unknown) {
					try {
						const info = gen[key](arg as never)
						const value = info.value
						if (info.done) {
							resolve(value)
						} else {
							Promise.resolve(value).then(
								(val: unknown) => step('next', val),
								(err: unknown) => step('throw', err)
							)
						}
					} catch (e) {
						reject(e)
					}
				}

				step('next', undefined)
			})
		}
	}
}

const e = new WorkerSyncedMessagePort(nodeGlobal.self, 'VoipWebWasmWorker')

nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks = {
	onSignalingXmpp: function (n: any) {
		e.postMessage({
			type: 'waWasmWorkerCompatibleCallback',
			__name: 'onSignalingXmpp',
			peerJid: n.peerJid,
			callId: n.callId,
			xmlPayload: n.xmlPayload
		})
	},
	onCallEvent: function (n: any) {
		e.postMessage({
			type: 'waWasmWorkerCompatibleCallback',
			__name: 'onCallEvent',
			eventType: n.eventType,
			userData: n.userData,
			eventDataJson: n.eventDataJson
		})
	},
	sendDataToRelay: function (n: any) {
		const t = n.data
		const r = n.len
		const o = n.ip
		const a = n.port
		e.postMessage({
			type: 'waWasmWorkerCompatibleCallback',
			__name: 'sendDataToRelay',
			data: t,
			len: r,
			ip: o,
			port: a
		})
		return r || (t ? t.length || t.byteLength || 0 : 0)
	},
	loggingCallback: function (n: any) {
		try {
			e.postMessage(Object.assign({ type: 'waWasmWorkerCompatibleCallback', __name: 'loggingCallback' }, n))
		} catch (err) {}
	},
	initCaptureDriverJS: function (n: any) {
		e.postMessage(
			Object.assign(
				{
					type: 'waWasmWorkerCompatibleCallback',
					__name: 'initCaptureDriverJS'
				},
				n
			)
		)
		return 0
	},
	startCaptureJS: function () {
		e.postMessage({
			type: 'waWasmWorkerCompatibleCallback',
			__name: 'startCaptureJS'
		})
		return 0
	},
	stopCaptureJS: function () {
		e.postMessage({
			type: 'waWasmWorkerCompatibleCallback',
			__name: 'stopCaptureJS'
		})
		return 0
	},
	initPlaybackDriverJS: function (n: any) {
		e.postMessage(
			Object.assign(
				{
					type: 'waWasmWorkerCompatibleCallback',
					__name: 'initPlaybackDriverJS'
				},
				n
			)
		)
		return 0
	},
	startPlaybackJS: function () {
		e.postMessage({
			type: 'waWasmWorkerCompatibleCallback',
			__name: 'startPlaybackJS'
		})
		return 0
	},
	stopPlaybackJS: function () {
		e.postMessage({
			type: 'waWasmWorkerCompatibleCallback',
			__name: 'stopPlaybackJS'
		})
		return 0
	},
	startVideoCaptureJS: function (n: any) {
		e.postMessage(
			Object.assign(
				{
					type: 'waWasmWorkerCompatibleCallback',
					__name: 'startVideoCaptureJS'
				},
				n
			)
		)
		return 0
	},
	stopVideoCaptureJS: function () {
		e.postMessage({
			type: 'waWasmWorkerCompatibleCallback',
			__name: 'stopVideoCaptureJS'
		})
		return 0
	},
	onVideoFrameWasmToJs: function (n: any) {
		e.postMessage(
			{
				type: 'waWasmWorkerCompatibleCallback',
				__name: 'onVideoFrameWasmToJs',
				userJid: n.userJid,
				frameBuffer: n.frameBuffer,
				width: n.width,
				height: n.height,
				orientation: n.orientation,
				format: n.format,
				timestamp: n.timestamp,
				isKeyFrame: n.isKeyFrame
			},
			[n.frameBuffer]
		)
	},
	startDesktopCaptureJS: function (n: any) {
		e.postMessage(
			Object.assign(
				{
					type: 'waWasmWorkerCompatibleCallback',
					__name: 'startDesktopCaptureJS'
				},
				n
			)
		)
		return 0
	},
	stopDesktopCaptureJS: function () {
		e.postMessage({
			type: 'waWasmWorkerCompatibleCallback',
			__name: 'stopDesktopCaptureJS'
		})
		return 0
	},
	cryptoHkdfExtractWithSaltAndExpand: function (t: any) {
		const i = new Uint8Array(t.key_)
		const l = t.salt_ ? new Uint8Array(t.salt_) : undefined
		const s = WABinary.Binary.build(t.info_).readByteArrayView()
		return WACryptoHkdfSync.hkdf(i, l, s, t.length)
	},
	hmacSha256KeyGenerator: function (t: any) {
		const r = new Uint8Array(t.data_)
		const a = new Uint8Array(t.key_)
		return new Sha256HMacBuilder(a).update(r).finish()
	},
	isParticipantKnownContact: function (_t: any) {
		void _t
		return false
	},
	getPersistentDirectoryPath: function () {
		return WAWebVoipPersistentFS.getVoipPersistentDirectoryPath()
	},
	getBrowserAudioProcessingStatus: function () {
		return 7
	},
	getBweModelPath: function () {
		return null
	},
	videoFrameConsumed: function () {},
	dataChannelStateCallback: function () {}
}

let wasmLoader: ((...args: any[]) => any) | null = null

if (typedWorkerData && (typedWorkerData.loaderCode || typedWorkerData.workerModulesCode)) {
	try {
		const modulePrelude = 'var __d = global.__d, __r = global.__r;\n'
		const savedCallbacks = nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks
		if (typedWorkerData.workerModulesCode) {
			const workerScript = new vm.Script(modulePrelude + typedWorkerData.workerModulesCode, {
				filename: 'workerModulesCode-SEM22icu2S7.js'
			})
			workerScript.runInThisContext()
		}

		if (typedWorkerData.loaderCode) {
			const loaderScript = new vm.Script(modulePrelude + typedWorkerData.loaderCode, {
				filename: 'loaderCode-1eFv_3F3hOU.js'
			})
			loaderScript.runInThisContext()
		}

		if (!nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks?.loggingCallback) {
			nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks = savedCallbacks
		}

		wasmLoader = resolveLoaderModule()
		try {
			const jsWorkerModule = nodeGlobal.__r('WAWebVoipJsWorkerMessageHandler')
			if (jsWorkerModule) {
				WAWebVoipJsWorkerMessageHandler = jsWorkerModule.default ?? jsWorkerModule
			}
		} catch (e) {}
	} catch (e) {}
}

if (!wasmLoader) {
	const resourcesPath = typedWorkerData?.resourcesPath || path.join(workerDir, 'wasm-resources')
	const rsrcPath = path.join(resourcesPath, 'loader.js')
	if (fs.existsSync(rsrcPath)) {
		try {
			const loaderCode = fs.readFileSync(rsrcPath, 'utf8')
			const savedCallbacks = nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks
			const script = new vm.Script(loaderCode, { filename: rsrcPath })
			script.runInThisContext()
			if (!nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks?.loggingCallback) {
				nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks = savedCallbacks
			}

			wasmLoader = resolveLoaderModule()
		} catch (e) {}
	}
}

let s: any = {}
let u = false
let _: any = null
let jsWorkerRawVideoFramePtr = 0
let jsWorkerRawVideoFrameSize = 0
let jsWorkerMessageHandlerActive = false

const c = (condition: unknown, msg: string): void => {
	if (!condition) {
		throw 'Assertion failed: ' + msg
	}
}

const d = (..._args: any[]): void => {
	void _args
}

const m = (...args: any[]): void => {
	const text = args.join(' ')
	nodeGlobal.postMessage({
		cmd: 'alert',
		text: text,
		threadId: s._pthread_self ? s._pthread_self() : undefined
	})
}

const p = d

nodeGlobal.self.alert = m

s.instantiateWasm = function (
	imports: WebAssembly.Imports,
	successCallback: (instance: WebAssembly.Instance) => unknown
) {
	const wasmModule = nullthrows(s.wasmModule)
	s.wasmModule = null
	const instance = new WebAssembly.Instance(wasmModule, imports)
	return successCallback(instance)
}

nodeGlobal.self.onunhandledrejection = function (event: any) {
	throw event.reason ?? event
}

const getActiveWasmModule = (): any => {
	return _ || nodeGlobal.self.__waModule || s
}

const releaseJsWorkerRawVideoFrameBuffer = (moduleRef: any): void => {
	if (jsWorkerRawVideoFramePtr && moduleRef && typeof moduleRef._free === 'function') {
		try {
			moduleRef._free(jsWorkerRawVideoFramePtr)
		} catch {}
	}

	jsWorkerRawVideoFramePtr = 0
	jsWorkerRawVideoFrameSize = 0
}

const handleRawVideoFrameOnJsWorker = (msg: any): void => {
	const moduleRef = getActiveWasmModule()
	const sendFrameFn = msg?.useDesktopCapture ? moduleRef?.onDesktopCaptureDataFromJs : moduleRef?.onVideoDataFromJs
	const frameBuffer = msg?.frameBuffer
	const width = Math.max(0, Math.trunc(Number(msg?.width || 0)))
	const height = Math.max(0, Math.trunc(Number(msg?.height || 0)))
	const fps = Math.max(1, Math.trunc(Number(msg?.fps || 0)) || 1)
	const orientation = Math.trunc(Number(msg?.orientation ?? 1))
	const format = Math.trunc(Number(msg?.format ?? 1))
	const timestamp = Math.trunc(Number(msg?.timestamp || 0))
	if (
		!moduleRef ||
		typeof moduleRef._malloc !== 'function' ||
		typeof moduleRef._free !== 'function' ||
		typeof sendFrameFn !== 'function' ||
		!(frameBuffer instanceof ArrayBuffer || ArrayBuffer.isView(frameBuffer))
	) {
		return
	}

	const bytes = ArrayBuffer.isView(frameBuffer)
		? new Uint8Array(frameBuffer.buffer, frameBuffer.byteOffset, frameBuffer.byteLength)
		: new Uint8Array(frameBuffer)
	if (bytes.byteLength === 0 || width <= 0 || height <= 0) {
		return
	}

	if (!jsWorkerRawVideoFramePtr || jsWorkerRawVideoFrameSize < bytes.byteLength) {
		releaseJsWorkerRawVideoFrameBuffer(moduleRef)
		jsWorkerRawVideoFramePtr = Number(moduleRef._malloc(bytes.byteLength)) || 0
		jsWorkerRawVideoFrameSize = jsWorkerRawVideoFramePtr ? bytes.byteLength : 0
	}

	if (!jsWorkerRawVideoFramePtr || jsWorkerRawVideoFrameSize < bytes.byteLength) {
		return
	}

	moduleRef.GROWABLE_HEAP_U8().set(bytes, jsWorkerRawVideoFramePtr)
	try {
		sendFrameFn.call(moduleRef, jsWorkerRawVideoFramePtr, bytes.byteLength, width, height, fps, format, orientation)
	} catch (error: any) {
		if (error?.name !== 'BindingError') {
			throw error
		}

		try {
			sendFrameFn.call(moduleRef, jsWorkerRawVideoFramePtr, bytes.byteLength, width, height, fps, format)
		} catch (legacyError: any) {
			if (legacyError?.name !== 'BindingError') {
				throw legacyError
			}

			sendFrameFn.call(
				moduleRef,
				jsWorkerRawVideoFramePtr,
				bytes.byteLength,
				width,
				height,
				orientation,
				format,
				timestamp
			)
		}
	}
}

function f(t: any): void {
	try {
		if (t.cmd === 'load') {
			const wasmModule = t.wasmModule
			const wasmMemory = t.wasmMemory
			const workerID = t.workerID
			const handlers = t.handlers
			const pendingMessages: any[] = []
			function g(msg: any): void {
				pendingMessages.push(msg)
			}

			e.removeMessageListener('cmd', f)
			e.addMessageListener('cmd', g)
			nodeGlobal.self.startWorker = function (module: any) {
				nodeGlobal.self.__waModule = module
				nodeGlobal.__waModule = module
				s = module
				e.postMessage({ type: 'cmd', cmd: 'loaded' })
				for (const msg of pendingMessages) {
					f(msg)
				}

				e.removeMessageListener('cmd', g)
				e.addMessageListener('cmd', f)
			}

			s.wasmModule = wasmModule
			function h(name: string): void {
				s[name] = function () {
					const args = Array.from(arguments)
					e.postMessage({
						type: 'cmd',
						cmd: 'callHandler',
						callHandler: { handler: name, args: args }
					})
				}
			}

			for (const handler of handlers) {
				h(handler)
			}

			s.wasmMemory = wasmMemory
			s.buffer = s.wasmMemory.buffer
			s.workerID = workerID
			s.ENVIRONMENT_IS_PTHREAD = true
			if (!s.WhatsAppVoipWasmWorkerCompatibleCallbacks) {
				s.WhatsAppVoipWasmWorkerCompatibleCallbacks = nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks
			}

			if (wasmLoader) {
				hideNodeEnv()
				wasmLoader(s).then(
					asyncToGeneratorRuntime.asyncToGenerator(function* (module: any) {
						if (!module.WhatsAppVoipWasmWorkerCompatibleCallbacks) {
							module.WhatsAppVoipWasmWorkerCompatibleCallbacks =
								nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks
						}

						if (!s.WhatsAppVoipWasmWorkerCompatibleCallbacks?.loggingCallback) {
							s.WhatsAppVoipWasmWorkerCompatibleCallbacks = nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks
						}

						_ = module
						try {
							yield WAWebVoipPersistentFS.initPersistentFS(_)
						} catch (err) {}
					})
				)
			} else {
				e.postMessage({ type: 'cmd', cmd: 'loaded' })
			}
		} else if (t.cmd === 'run') {
			const pthread_ptr = t.pthread_ptr
			if (s.__emscripten_thread_init) {
				s.__emscripten_thread_init(pthread_ptr, 0, 0, 1)
			}

			if (s.__emscripten_thread_mailbox_await) {
				s.__emscripten_thread_mailbox_await(pthread_ptr)
			}

			c(!!pthread_ptr, 'pthread_ptr is required in event ' + t.cmd)
			if (s.establishStackSpace) {
				s.establishStackSpace()
			}

			if (s.PThread) {
				s.PThread.receiveObjectTransfer(t)
			}

			if (s.PThread) {
				s.PThread.threadInitTLS()
			}

			if (!u) {
				if (s.__embind_initialize_bindings) {
					s.__embind_initialize_bindings()
				}

				u = true
			}

			try {
				if (s.invokeEntryPoint) {
					s.invokeEntryPoint(t.start_routine, t.arg)
				}
			} catch (err) {
				if (err !== 'unwind') {
					throw err
				}
			}
		} else if (t.cmd === 'cancel') {
			if (s._pthread_self?.()) {
				if (s.__emscripten_thread_exit) {
					s.__emscripten_thread_exit(-1)
				}
			}
		} else if (t.target !== 'setimmediate') {
			if (t.cmd === 'checkMailbox') {
				if (u && s.checkMailbox) {
					s.checkMailbox()
				}
			} else if (t.cmd === 'jsWorkerCmd') {
				return
			} else if (t.cmd) {
				p('worker.js received unknown command ' + t.cmd)
				p(t)
			}
		}
	} catch (err: any) {
		p('worker.js onmessage() captured an uncaught exception: ' + err)
		if (err?.stack) {
			p(err.stack)
		}

		if (s.__emscripten_thread_crashed) {
			s.__emscripten_thread_crashed()
		}

		throw err
	}
}

e.addMessageListener('cmd', f)

e.addMessageListener('jsWorkerCmd', (msg: any) => {
	try {
		if (msg?.jsWorkerCmd === 'pushRawVideoFrame') {
			if (!jsWorkerMessageHandlerActive) {
				return
			}

			return handleRawVideoFrameOnJsWorker(msg)
		}

		if (msg?.jsWorkerCmd === 'releaseRawVideoFrameBuffer') {
			if (!jsWorkerMessageHandlerActive) {
				return
			}

			return releaseJsWorkerRawVideoFrameBuffer(getActiveWasmModule())
		}

		jsWorkerMessageHandlerActive = true
		return WAWebVoipJsWorkerMessageHandler.handleJsWorkerMessage(_, msg)
	} catch (err) {
		throw err
	}
})

e.addMessageListener('waWasmWorkerCompatibleCallback', (msg: any) => {
	const callbackName = msg.__name
	if (!callbackName) {
		return
	}

	if (!nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks) {
		return
	}

	if (typeof nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks[callbackName] !== 'function') {
		return
	}

	try {
		if (['startCaptureJS', 'startPlaybackJS', 'stopCaptureJS', 'stopPlaybackJS'].includes(callbackName)) {
			nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks[callbackName]()
		} else {
			const args: Record<string, any> = {}
			for (const key in msg) {
				if (key !== 'type' && key !== '__name' && !key.startsWith('__')) {
					args[key] = msg[key]
				}
			}

			nodeGlobal.self.WhatsAppVoipWasmWorkerCompatibleCallbacks[callbackName](args)
		}
	} catch (err) {}
})

if (parentPort) {
	parentPort.postMessage({ type: 'worker_ready' })
}

// `restoreNodeEnv` no se invoca en el origen (solo se define, como
// contrapartida de `hideNodeEnv`); se referencia aquí para conservarla.
void restoreNodeEnv
