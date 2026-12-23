/**
 * src/Voip/video-feeder.ts
 *
 * Alimenta vídeo (tramas I420 crudas) a una llamada VoIP: decodifica la
 * fuente con ffmpeg y emite tramas a ritmo real. También se usa para
 * compartir pantalla (el motor pide tramas de "escritorio" por el mismo
 * camino).
 *
 * Portado a TypeScript desde Elaina (`src/Voip/video-feeder.js`, MIT).
 * El stack VoIP se atribuye en el NOTICE.md de Elaina al proyecto
 * `baileys-caller` de ShellTear, portado a ESM.
 *
 * RIESGO (heredado del origen, anotado a propósito): hace `spawn(ffmpeg)`
 * con la fuente que le pasa quien llama (ver `audio-feeder.ts`: misma
 * advertencia — la fuente NUNCA debe venir directa de un mensaje de chat
 * sin validar; se aceptan rutas locales, URLs y filtros `lavfi:`).
 * Sin dependencias nuevas: `ffmpeg` es un binario externo opcional.
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { spawn } from 'node:child_process'
import type { FeederHooks } from './audio-feeder.js'

const PREBUFFER_FRAMES = 3
const MAX_QUEUED_FRAMES = 90
const RESUME_QUEUE_FRAMES = 30
const RESYNC_AFTER_MS = 400

/** Formato de trama que espera el motor: I420 (YUV 4:2:0 planar). */
export const VIDEO_FORMAT_I420 = 1

/**
 * Decodifica vídeo a tramas I420 con ffmpeg y las emite a `fps` tramas/s.
 * Con una imagen como fuente la repite en bucle; sin fuente emite negro.
 */
export class VideoFeeder {
	readonly width: number
	readonly height: number
	readonly fps: number
	readonly onFrame: (frame: Buffer, width: number, height: number, fps: number) => void
	readonly source: string | null
	readonly onTrackStart: (track: string) => void
	readonly onTrackEnd: (track: string) => void
	readonly onIdle: () => void
	readonly ffmpegPath: string

	underflowFrames = 0
	framesEmitted = 0
	tracksPlayed = 0
	rebuffers = 0

	private _proc: ChildProcessWithoutNullStreams | null = null
	private _playlist: string[] = []
	private _current: string | null = null
	private _sourceEnded = false
	private _idle = false
	private _pendingParts: Buffer[] = []
	private _pendingBytes = 0
	private _queue: Buffer[] = []
	private _emitTimer: ReturnType<typeof setTimeout> | null = null
	private _startedAtMs = 0
	private _emitIndex = 0
	private _buffering = true
	private _running = false
	private _lastFrame: Buffer | null = null
	private readonly _frameBytes: number
	private readonly _frameIntervalMs: number

	constructor(
		width: number,
		height: number,
		fps: number,
		onFrame: (frame: Buffer, width: number, height: number, fps: number) => void,
		source: string | null = null,
		hooks: FeederHooks = {}
	) {
		this.width = Math.max(2, Math.floor((Math.trunc(Number(width)) || 640) / 2) * 2)
		this.height = Math.max(2, Math.floor((Math.trunc(Number(height)) || 480) / 2) * 2)
		this.fps = fps
		this.onFrame = onFrame
		this.source = source
		this.onTrackStart = hooks.onTrackStart ?? (() => {})
		this.onTrackEnd = hooks.onTrackEnd ?? (() => {})
		this.onIdle = hooks.onIdle ?? (() => {})
		this.ffmpegPath = hooks.ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg'
		this._frameBytes = Math.floor((this.width * this.height * 3) / 2)
		this._frameIntervalMs = 1000 / this.fps
	}

	get queuedFrames(): number {
		return this._queue.length
	}

	get playlistLength(): number {
		return this._playlist.length
	}

	get currentTrack(): string | null {
		return this._current
	}

	get idle(): boolean {
		return this._idle
	}

	enqueue(source: string | string[]): number {
		const tracks = Array.isArray(source) ? source : [source]
		for (const track of tracks) {
			if (track) {
				this._playlist.push(track)
			}
		}

		if (this._running && !this._proc) {
			this._advance()
		}

		return this._playlist.length
	}

	clearPlaylist(): void {
		this._playlist = []
	}

	skip(): boolean {
		if (!this._proc) {
			return false
		}

		this._stopSource()
		this._advance()
		return true
	}

	start(playlist?: string[]): void {
		if (this._running) {
			return
		}

		this._running = true
		this._idle = false
		this._buffering = true
		this._emitIndex = 0
		this._startedAtMs = 0
		const initial = playlist ?? (this.source ? [this.source] : [])
		this._playlist = Array.isArray(initial) ? [...initial] : [initial]
		this._advance()
		this._schedule()
	}

	stop(): void {
		this._running = false
		if (this._emitTimer) {
			clearTimeout(this._emitTimer)
			this._emitTimer = null
		}

		this._stopSource()
		this._playlist = []
		this._current = null
		this._pendingParts = []
		this._pendingBytes = 0
		this._queue = []
		this._lastFrame = null
		this._buffering = true
	}

	private _stopSource(): void {
		const proc = this._proc
		this._proc = null
		if (proc) {
			proc.stdout?.removeAllListeners('data')
			proc.removeAllListeners('exit')
			try {
				proc.kill?.('SIGTERM')
			} catch {}
		}
	}

	private _advance(): void {
		const next = this._playlist.shift()
		if (!next) {
			this._current = null
			if (!this._idle) {
				this._idle = true
				this.onIdle()
			}

			return
		}

		this._idle = false
		this._current = next
		this._sourceEnded = false
		this._buffering = true
		this._spawn(next)
		this.tracksPlayed += 1
		this.onTrackStart(next)
	}

	private _spawn(source: string): void {
		const proc = spawn(this.ffmpegPath, [
			'-hide_banner',
			'-loglevel',
			'error',
			'-thread_queue_size',
			'512',
			...this._resolveInputArgs(source),
			'-vf',
			`scale=${this.width}:${this.height}:force_original_aspect_ratio=decrease,pad=${this.width}:${this.height}:(ow-iw)/2:(oh-ih)/2,fps=${this.fps}`,
			'-pix_fmt',
			'yuv420p',
			'-f',
			'rawvideo',
			'-an',
			'pipe:1'
		])
		this._proc = proc
		proc.stdout.on('data', chunk => this._absorb(chunk))
		proc.stderr.on('data', chunk => {
			process.stderr.write(`[VideoFeeder] ${chunk.toString().trim()}\n`)
		})
		proc.on('error', err => {
			if (this._proc !== proc) {
				return
			}

			process.stderr.write(`[VideoFeeder] ffmpeg error: ${err?.message || err}\n`)
			this._proc = null
			this._sourceEnded = true
		})
		proc.on('exit', code => {
			if (this._proc !== proc) {
				return
			}

			if (code !== 0 && code !== null) {
				process.stderr.write(`[VideoFeeder] ffmpeg exited with code=${code}\n`)
			}

			this._proc = null
			this._sourceEnded = true
		})
	}

	private _resolveInputArgs(source: string | null = this.source): string[] {
		if (!source || source === 'black') {
			return ['-re', '-f', 'lavfi', '-i', `color=c=black:s=${this.width}x${this.height}:r=${this.fps}`]
		}

		if (source.startsWith('lavfi:')) {
			return ['-re', '-f', 'lavfi', '-i', source.slice('lavfi:'.length)]
		}

		if (/\.(jpe?g|png|webp|bmp|gif)$/i.test(source)) {
			return ['-re', '-loop', '1', '-i', source]
		}

		return ['-re', '-i', source]
	}

	private _absorb(chunk: Buffer): void {
		this._pendingParts.push(chunk)
		this._pendingBytes += chunk.length
		while (this._pendingBytes >= this._frameBytes) {
			if (this._queue.length >= MAX_QUEUED_FRAMES) {
				this._proc?.stdout.pause()
				return
			}

			this._queue.push(this._takeFrame())
		}
	}

	private _takeFrame(): Buffer {
		const only = this._pendingParts[0]
		const frame =
			this._pendingParts.length === 1 && only?.length === this._frameBytes
				? (this._pendingParts.shift() as Buffer)
				: this._takeFromParts()
		this._pendingBytes -= this._frameBytes
		return frame
	}

	private _takeFromParts(): Buffer {
		const frame = Buffer.allocUnsafe(this._frameBytes)
		let filled = 0
		while (filled < this._frameBytes) {
			const part = this._pendingParts[0]
			if (!part) {
				break
			}

			const take = Math.min(part.length, this._frameBytes - filled)
			part.copy(frame, filled, 0, take)
			filled += take
			if (take === part.length) {
				this._pendingParts.shift()
			} else {
				this._pendingParts[0] = part.subarray(take)
			}
		}

		return frame
	}

	private _schedule(delayMs?: number): void {
		if (!this._running) {
			return
		}

		if (this._startedAtMs === 0) {
			this._startedAtMs = Date.now()
		}

		const target = this._startedAtMs + this._emitIndex * this._frameIntervalMs
		const now = Date.now()
		if (now - target > this._frameIntervalMs * 2) {
			this._startedAtMs = now - this._emitIndex * this._frameIntervalMs
		}

		this._emitTimer = setTimeout(
			() => {
				this._emitTimer = null
				this._tick()
			},
			delayMs !== undefined ? delayMs : Math.max(1, target - now)
		)
	}

	private _tick(): void {
		if (!this._running && !this._proc) {
			return
		}

		if (this._sourceEnded && !this._queue.length && !this._pendingBytes) {
			this._sourceEnded = false
			const finished = this._current
			this._current = null
			this.onTrackEnd(finished as string)
			this._advance()
		}

		if (this._buffering) {
			if (this._queue.length < PREBUFFER_FRAMES && this._proc) {
				this._startedAtMs = 0
				this._emitIndex = 0
				// Espera de buffering con delay real: reprogramar a 0 ms
				// aquí era un busy loop que quemaba un núcleo entero
				// (CPU 101%) y congelaba bot y panel mientras ffmpeg
				// tardaba en llenar el prebuffer.
				this._schedule(Math.max(50, this._frameIntervalMs))
				return
			}

			this._buffering = false
		}

		const frame = this._queue.shift()
		if (frame) {
			this._lastFrame = frame
			this.onFrame(frame, this.width, this.height, this.fps)
		} else {
			this.underflowFrames += 1
			if (this._lastFrame) {
				this.onFrame(this._lastFrame, this.width, this.height, this.fps)
			}

			if (this._proc) {
				this.rebuffers += 1
				this._buffering = true
			}
		}

		this.framesEmitted += 1
		this._emitIndex += 1
		if (this._proc?.stdout.isPaused() && this._queue.length <= RESUME_QUEUE_FRAMES) {
			this._proc.stdout.resume()
		}

		this._schedule()
	}
}

export default VideoFeeder
