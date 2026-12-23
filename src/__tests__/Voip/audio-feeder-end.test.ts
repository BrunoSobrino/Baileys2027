import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AudioFeeder } from '../../Voip/audio-feeder.js'

// ffmpeg falso: emite PCM f32le con un resto parcial al final
// (1 chunk completo de 320 muestras + medio chunk) y termina.
// El PCM real de un MP3/TTS casi nunca es múltiplo exacto del chunk.
const fakeFfmpeg = (): string => {
	const dir = mkdtempSync(join(tmpdir(), 'voip-feeder-'))
	const script = join(dir, 'ffmpeg-fake.cjs')
	writeFileSync(
		script,
		`#!/usr/bin/env node
const full = Buffer.alloc(320 * 4, 1)
const partial = Buffer.alloc(160 * 4, 2)
process.stdout.write(Buffer.concat([full, partial]), () => process.exit(0))
`
	)
	chmodSync(script, 0o755)
	return script
}

const hangingFfmpeg = (): string => {
	const dir = mkdtempSync(join(tmpdir(), 'voip-feeder-'))
	const script = join(dir, 'ffmpeg-hang.cjs')
	writeFileSync(
		script,
		`#!/usr/bin/env node
process.stdout.write(Buffer.alloc(320 * 4, 1))
setInterval(() => {}, 1000)
`
	)
	chmodSync(script, 0o755)
	return script
}

describe('AudioFeeder end of playlist', () => {
	it('fires onIdle when ffmpeg hangs without producing PCM', async () => {
		const idle = new Promise<void>(resolve => {
			const feeder = new AudioFeeder(16000, 1, 320, () => {}, 'track.mp3', {
				ffmpegPath: hangingFfmpeg(),
				stallMs: 300,
				onIdle: () => {
					feeder.stop()
					resolve()
				}
			})
			feeder.start()
		})
		let timer: ReturnType<typeof setTimeout> | undefined
		await Promise.race([
			idle,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error('onIdle never fired on stall')), 3000)
			})
		]).finally(() => clearTimeout(timer))
	})

	it('fires onIdle when the last track ends with a partial PCM chunk', async () => {
		const chunks: Float32Array[] = []
		let trackEnds = 0
		const idle = new Promise<void>(resolve => {
			const feeder = new AudioFeeder(16000, 1, 320, chunk => chunks.push(chunk), 'track.mp3', {
				ffmpegPath: fakeFfmpeg(),
				onTrackEnd: () => {
					trackEnds += 1
				},
				onIdle: () => {
					feeder.stop()
					resolve()
				}
			})
			feeder.start()
		})
		let timer: ReturnType<typeof setTimeout> | undefined
		await Promise.race([
			idle,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error('onIdle never fired')), 3000)
			})
		]).finally(() => clearTimeout(timer))
		expect(trackEnds).toBe(1)
		// Chunk completo + resto parcial rellenado con silencio.
		expect(chunks.length).toBeGreaterThanOrEqual(2)
		expect(chunks[1]?.length).toBe(320)
		expect(chunks[1]?.[200]).toBe(0)
	})

	it('does not busy-loop while buffering (CPU stays low)', async () => {
		const feeder = new AudioFeeder(16000, 1, 320, () => {}, 'track.mp3', {
			ffmpegPath: hangingFfmpeg(),
			stallMs: 10000
		})
		const cpu0 = process.cpuUsage()
		feeder.start()
		await new Promise(resolve => setTimeout(resolve, 700))
		feeder.stop()
		const cpu = process.cpuUsage(cpu0)
		const cpuMs = (cpu.user + cpu.system) / 1000
		// Antes: la espera de buffering reprogramaba a 0 ms y quemaba
		// un núcleo entero (~700 ms de CPU en 700 ms de reloj).
		expect(cpuMs).toBeLessThan(300)
	})
})
