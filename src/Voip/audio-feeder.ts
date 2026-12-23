/**
 * src/Voip/audio-feeder.ts
 *
 * Alimenta audio (PCM f32le) a una llamada VoIP: decodifica la fuente con
 * ffmpeg y emite trozos a ritmo real.
 *
 * Portado a TypeScript desde Elaina (`src/Voip/audio-feeder.js`, MIT).
 * El stack VoIP se atribuye en el NOTICE.md de Elaina al proyecto
 * `baileys-caller` de ShellTear, portado a ESM.
 *
 * RIESGO (heredado del origen, anotado a propósito): hace `spawn(ffmpeg)`
 * con la fuente que le pasa quien llama. La fuente NUNCA debe venir directa
 * de un mensaje de chat sin validar: se aceptan rutas locales, URLs
 * http(s) y filtros `lavfi:` — un `lavfi:` arbitrario es ejecución de
 * filtros ffmpeg con la entrada que se le dé. El binario se resuelve por
 * `hooks.ffmpegPath`, `process.env.FFMPEG_PATH` o `ffmpeg` en el PATH.
 * Sin dependencias nuevas: `ffmpeg` es un binario externo opcional; sin él
 * el feeder falla al hacer spawn y la llamada sigue sin audio.
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { spawn } from 'node:child_process'

const PREBUFFER_CHUNKS = 12
const REBUFFER_CHUNKS = 6
const MAX_QUEUED_CHUNKS = 1024
const RESUME_QUEUE_CHUNKS = 256
const DEFAULT_STALL_MS = 5000

/** Hooks opcionales del feeder (los mismos en audio y vídeo). */
export interface FeederHooks {
	onTrackStart?: (track: string) => void
	onTrackEnd?: (track: string) => void
	onIdle?: () => void
	ffmpegPath?: string
	/** Ms sin PCM de ffmpeg (cola vacía) antes de dar la pista por muerta. */
	stallMs?: number
	/** Debug enmascarado (sin rutas/URLs): PCM, stall, idle, fin de pista. */
	logger?: (...args: any[]) => void
}

/**
 * Decodifica audio a PCM f32le con ffmpeg y lo emite en trozos de
 * `framesPerChunk` muestras por canal, a ritmo real.
 */
export class AudioFeeder {
	readonly sampleRate: number
	readonly channels: number
	readonly framesPerChunk: number
	readonly onChunk: (chunk: Float32Array) => void
	readonly source: string
	readonly onTrackStart: (track: string) => void
	readonly onTrackEnd: (track: string) => void
	readonly onIdle: () => void
	readonly ffmpegPath: string
	readonly stallMs: number
	readonly _debugLog: (...args: any[]) => void

	droppedChunks = 0
	underflowChunks = 0
	bytesProduced = 0
	chunksEmitted = 0
	rebuffers = 0
	tracksPlayed = 0

	private _proc: ChildProcessWithoutNullStreams | null = null
	private _playlist: string[] = []
	private _current: string | null = null
	private _sourceEnded = false
	private _idle = false
	private _pendingParts: Buffer[] = []
	private _pendingBytes = 0
	private _queue: Float32Array[] = []
	private _emitTimer: ReturnType<typeof setTimeout> | null = null
	private _startedAtMs = 0
	private _emitIndex = 0
	private _buffering = true
	private _running = false
	private _suspended = false
	private _lastDataAtMs = 0
	private _trackBytesAtStart = 0
	private _trackStartedAtMs = 0
	private _firstPcmLogged = false
	private _lastStatsAtMs = 0
	private readonly _chunkSamples: number
	private readonly _chunkBytes: number
	private readonly _chunkIntervalMs: number

	constructor(
		sampleRate: number,
		channels: number,
		framesPerChunk: number,
		onChunk: (chunk: Float32Array) => void,
		source = 'silence',
		hooks: FeederHooks = {}
	) {
		this.sampleRate = sampleRate
		this.channels = channels
		this.framesPerChunk = framesPerChunk
		this.onChunk = onChunk
		this.source = source
		this.onTrackStart = hooks.onTrackStart ?? (() => {})
		this.onTrackEnd = hooks.onTrackEnd ?? (() => {})
		this.onIdle = hooks.onIdle ?? (() => {})
		this.ffmpegPath = hooks.ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg'
		this.stallMs = hooks.stallMs && hooks.stallMs > 0 ? hooks.stallMs : DEFAULT_STALL_MS
		this._debugLog = typeof hooks.logger === 'function' ? hooks.logger : () => {}

		this._chunkSamples = this.framesPerChunk * this.channels
		this._chunkBytes = this._chunkSamples * Float32Array.BYTES_PER_ELEMENT
		this._chunkIntervalMs = (this.framesPerChunk / this.sampleRate) * 1000
	}

	private _sourceKind(source: string): string {
		if (!source || source === 'silence') return 'silence'
		if (/^https?:\/\//.test(source)) return 'url'
		if (source.startsWith('lavfi:')) return 'lavfi'
		return 'file'
	}

	private _stats(): Record<string, number> {
		return {
			bytesProduced: this.bytesProduced,
			chunksEmitted: this.chunksEmitted,
			queuedChunks: this._queue.length,
			pendingBytes: this._pendingBytes,
			underflowChunks: this.underflowChunks,
			rebuffers: this.rebuffers,
			tracksPlayed: this.tracksPlayed,
			playlistLength: this._playlist.length
		}
	}

	get queuedChunks(): number {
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
			this._debugLog('[RTC FEEDER START IGNORED]', this._stats())
			return
		}

		this._debugLog('[RTC FEEDER START]', {
			sourceKind: this._sourceKind(this.source),
			playlistLength: playlist?.length ?? (this.source ? 1 : 0),
			sampleRate: this.sampleRate,
			channels: this.channels,
			framesPerChunk: this.framesPerChunk
		})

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

	/** Pausa sin perder pista/cola: stop/start de captura del motor no
	 * debe reiniciar la playlist desde el inicio. */
	suspend(): void {
		if (!this._running || this._suspended) return
		this._suspended = true
		if (this._emitTimer) {
			clearTimeout(this._emitTimer)
			this._emitTimer = null
		}

		this._proc?.stdout.pause()
	}

	resume(): void {
		if (!this._running || !this._suspended) return
		this._suspended = false
		this._startedAtMs = 0
		this._emitIndex = 0
		this._proc?.stdout.resume()
		this._schedule()
	}

	get suspended(): boolean {
		return this._suspended
	}

	stop(): void {
		this._debugLog('[RTC FEEDER STOP]', { ...this._stats(), hadCurrent: !!this._current, hadProc: !!this._proc })
		this._running = false
		this._suspended = false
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
				this._debugLog('[RTC FEEDER ONIDLE]', this._stats())
				this.onIdle()
			}

			return
		}

		this._idle = false
		this._current = next
		this._trackBytesAtStart = this.bytesProduced
		this._trackStartedAtMs = Date.now()
		this._firstPcmLogged = false
		this._debugLog('[RTC FEEDER TRACK START]', {
			sourceKind: this._sourceKind(next),
			sourceLength: next.length,
			playlistLength: this._playlist.length
		})
		this._lastDataAtMs = Date.now()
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
			'-f',
			'f32le',
			'-ac',
			String(this.channels),
			'-ar',
			String(this.sampleRate),
			'pipe:1'
		])
		this._proc = proc
		proc.stdout.on('data', chunk => this._absorb(chunk))
		proc.stderr.on('data', chunk => {
			// Sin consola: el detalle va al logger (panel Errores del bot),
			// recortado y sin la fuente (puede traer URL/ruta).
			this._debugLog('[RTC FEEDER FFMPEG STDERR]', { length: chunk.length })
		})
		proc.on('error', err => {
			if (this._proc !== proc) {
				return
			}

			this._debugLog('[RTC FEEDER FFMPEG ERROR]', { message: String(err?.message || err).slice(0, 200) })
			this._proc = null
			this._sourceEnded = true
		})
		proc.on('exit', code => {
			if (this._proc !== proc) {
				return
			}

			this._debugLog('[RTC FEEDER FFMPEG EXIT]', {
				code,
				trackMs: this._trackStartedAtMs ? Date.now() - this._trackStartedAtMs : 0,
				trackBytes: this.bytesProduced - this._trackBytesAtStart,
				...this._stats()
			})

			this._proc = null
			this._sourceEnded = true
		})
	}

	private _resolveInputArgs(source: string = this.source): string[] {
		if (!source || source === 'silence') {
			return ['-re', '-f', 'lavfi', '-i', `aevalsrc=0:d=3600:s=${this.sampleRate}`]
		}

		if (source.startsWith('lavfi:')) {
			return ['-re', '-f', 'lavfi', '-i', source.slice('lavfi:'.length)]
		}

		return ['-re', '-i', source]
	}

	private _absorb(chunk: Buffer): void {
		if (!this._firstPcmLogged) {
			this._firstPcmLogged = true
			this._debugLog('[RTC FEEDER FIRST PCM]', {
				chunkBytes: chunk.length,
				trackMs: this._trackStartedAtMs ? Date.now() - this._trackStartedAtMs : 0
			})
		}

		this._lastDataAtMs = Date.now()
		this._pendingParts.push(chunk)
		this._pendingBytes += chunk.length
		this._drainPending(false)
	}

	// Pasa el PCM pendiente a la cola. Al terminar la fuente (`final`)
	// el resto parcial se rellena con silencio: el PCM de un MP3/TTS
	// casi nunca es múltiplo exacto del chunk y ese resto bloqueaba
	// para siempre el fin de pista (nunca llegaba onIdle y la llamada
	// no colgaba al acabar el audio).
	private _drainPending(final: boolean): void {
		while (this._pendingBytes >= this._chunkBytes) {
			if (this._queue.length >= MAX_QUEUED_CHUNKS) {
				this._proc?.stdout.pause()
				return
			}

			this._queue.push(this._takeChunk())
		}

		if (final && this._pendingBytes > 0 && this._queue.length < MAX_QUEUED_CHUNKS) {
			const frame = Buffer.alloc(this._chunkBytes)
			let filled = 0
			for (const part of this._pendingParts) {
				part.copy(frame, filled)
				filled += part.length
			}

			this._pendingParts = []
			this.bytesProduced += this._pendingBytes
			this._pendingBytes = 0
			const out = new Float32Array(this._chunkSamples)
			out.set(new Float32Array(frame.buffer, frame.byteOffset, this._chunkSamples))
			this._queue.push(out)
		}
	}

	private _takeChunk(): Float32Array {
		const only = this._pendingParts[0]
		const frame =
			this._pendingParts.length === 1 && only?.length === this._chunkBytes
				? (this._pendingParts.shift() as Buffer)
				: this._takeFromParts()
		this._pendingBytes -= this._chunkBytes
		this.bytesProduced += this._chunkBytes
		const out = new Float32Array(this._chunkSamples)
		out.set(new Float32Array(frame.buffer, frame.byteOffset, this._chunkSamples))
		return out
	}

	private _takeFromParts(): Buffer {
		const frame = Buffer.allocUnsafe(this._chunkBytes)
		let filled = 0
		while (filled < this._chunkBytes) {
			const part = this._pendingParts[0]
			if (!part) {
				break
			}

			const take = Math.min(part.length, this._chunkBytes - filled)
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

		const target = this._startedAtMs + this._emitIndex * this._chunkIntervalMs
		const now = Date.now()
		if (now - target > this._chunkIntervalMs * 2) {
			this._startedAtMs = now - this._emitIndex * this._chunkIntervalMs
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

		if (this._sourceEnded) {
			this._drainPending(true)
		}

		if (this._sourceEnded && !this._queue.length && !this._pendingBytes) {
			this._sourceEnded = false
			const finished = this._current
			this._current = null
			this.onTrackEnd(finished as string)
			this._advance()
			if (!this._running) {
				// onIdle colgó la llamada y paró el feeder.
				return
			}
		}

		// ffmpeg colgado (URL que no responde, proceso vivo sin salida):
		// sin PCM y sin cola, la pista nunca termina, onIdle nunca llega
		// y la llamada queda abierta emitiendo silencio para siempre,
		// con el cliente VoIP vivo encima del socket del bot.
		if (
			this._proc &&
			!this._sourceEnded &&
			this._queue.length < PREBUFFER_CHUNKS &&
			!this._pendingBytes &&
			this._lastDataAtMs > 0 &&
			Date.now() - this._lastDataAtMs > this.stallMs
		) {
			this._debugLog('[RTC FEEDER STALL]', {
				stallMs: this.stallMs,
				sinceDataMs: Date.now() - this._lastDataAtMs,
				...this._stats()
			})
			this._stopSource()
			this._sourceEnded = true
			this._drainPending(true)
			const finished = this._current
			this._current = null
			this.onTrackEnd(finished as string)
			this._advance()
			if (!this._running) {
				return
			}
		}

		if (this._buffering) {
			if (this._queue.length < PREBUFFER_CHUNKS && this._proc) {
				this._startedAtMs = 0
				this._emitIndex = 0
				// Espera de buffering con delay real: reprogramar a 0 ms
				// aquí era un busy loop que quemaba un núcleo entero
				// (CPU 101%) y congelaba bot y panel mientras ffmpeg
				// tardaba en llenar el prebuffer.
				this._schedule(Math.max(50, this._chunkIntervalMs))
				return
			}

			this._buffering = false
		}

		const chunk = this._queue.shift()
		if (chunk) {
			this.onChunk(chunk)
		} else {
			this.underflowChunks += 1
			this.onChunk(new Float32Array(this._chunkSamples))
			if (this._proc) {
				this.rebuffers += 1
				this._buffering = true
			}
		}

		this.chunksEmitted += 1
		this._emitIndex += 1
		if (this._buffering && this._queue.length >= REBUFFER_CHUNKS) {
			this._buffering = false
		}

		if (this._queue.length <= RESUME_QUEUE_CHUNKS) {
			this._drainPending(this._sourceEnded)
			if (this._proc?.stdout.isPaused()) {
				this._proc.stdout.resume()
			}
		}

		if (Date.now() - this._lastStatsAtMs >= 5000) {
			this._lastStatsAtMs = Date.now()
			this._debugLog('[RTC FEEDER PCM STATS]', {
				...this._stats(),
				sinceDataMs: this._lastDataAtMs ? Date.now() - this._lastDataAtMs : -1,
				sourceEnded: this._sourceEnded ? 1 : 0,
				buffering: this._buffering ? 1 : 0
			})
		}

		this._schedule()
	}
}

export default AudioFeeder
