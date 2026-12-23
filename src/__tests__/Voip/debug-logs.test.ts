import { jest } from '@jest/globals'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AudioFeeder } from '../../Voip/audio-feeder.js'
import { ActiveCall } from '../../Voip/index.js'

// Debug enmascarado: el log debe decir dónde se corta el colgado
// (feeder PCM/onIdle, end, espera de ack, forceEnd) sin filtrar la
// fuente de audio ni identificadores.
describe('VoIP debug logs', () => {
	it('logs end, terminate wait and force end without identifiers', async () => {
		const lines: string[] = []
		const call = new ActiveCall('SECRET-CALL-ID', { endCall: jest.fn() } as any)
		call._debugLog = (...args: any[]) => lines.push(args.map(a => JSON.stringify(a)).join(' '))
		call._terminateWaiter = () => Promise.resolve(null)
		call.end()
		await new Promise(resolve => setTimeout(resolve, 30))
		const all = lines.join('\n')
		expect(all).toContain('[RTC CALL END]')
		expect(all).toContain('[RTC ENGINE ENDCALL]')
		expect(all).toContain('[RTC TERMINATE WAIT DONE]')
		expect(all).toContain('local_end')
		expect(all).not.toContain('SECRET-CALL-ID')
	})

	it('logs feeder PCM and onIdle without the source', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'voip-feeder-debug-'))
		const script = join(dir, 'ffmpeg-fake.cjs')
		writeFileSync(
			script,
			`#!/usr/bin/env node\nprocess.stdout.write(Buffer.alloc(320 * 4, 1), () => process.exit(0))\n`
		)
		chmodSync(script, 0o755)
		const lines: string[] = []
		await new Promise<void>(resolve => {
			const feeder = new AudioFeeder(16000, 1, 320, () => {}, 'https://example.invalid/secret-track.mp3', {
				ffmpegPath: script,
				logger: (...args: any[]) => lines.push(args.map(a => JSON.stringify(a)).join(' ')),
				onIdle: () => {
					feeder.stop()
					resolve()
				}
			})
			feeder.start()
		})
		const all = lines.join('\n')
		expect(all).toContain('[RTC FEEDER TRACK START]')
		expect(all).toContain('[RTC FEEDER FIRST PCM]')
		expect(all).toContain('[RTC FEEDER ONIDLE]')
		expect(all).not.toContain('secret-track')
		expect(all).not.toContain('example.invalid')
	})
})
