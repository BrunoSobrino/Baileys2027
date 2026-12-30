import { mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { initAuthCreds } from '../../Utils/auth-utils'
import { BufferJSON } from '../../Utils/generics'
import {
	DecryptFailureGuard,
	isCredsRegistered,
	isCredsUsable,
	isSenderKeyDesyncError,
	validateAuthData,
	type SessionGuardEvent
} from '../../Utils/session-guard'
import { useSingleFileAuthState } from '../../Utils/use-single-file-auth-state'

const registeredCreds = () => {
	const creds = initAuthCreds()
	creds.registered = true
	creds.me = { id: '5210000000000:1@s.whatsapp.net', name: 'Test' }
	return creds
}

describe('session-guard validation', () => {
	it('accepts fresh and registered creds, rejects garbage', () => {
		expect(isCredsUsable(initAuthCreds())).toBe(true)
		expect(isCredsUsable(registeredCreds())).toBe(true)
		expect(isCredsUsable(null)).toBe(false)
		expect(isCredsUsable({})).toBe(false)
		expect(isCredsUsable({ noiseKey: 'x', signedIdentityKey: {}, registrationId: 1 })).toBe(false)
		expect(isCredsRegistered(registeredCreds())).toBe(true)
		expect(isCredsRegistered(initAuthCreds())).toBe(false)
	})

	it('quarantines only corrupt entries and keeps the rest', () => {
		const creds = registeredCreds()
		const result = validateAuthData({
			creds,
			'session123.1': { record: 'ok' },
			'session999.1': 'corrupt-string',
			'sender-keygroup::author': Buffer.from([1, 2, 3]),
			'pre-key5': null,
			'unknown-thing': 42
		})
		expect(result.data['creds']).toBe(creds)
		expect(result.data['session123.1']).toEqual({ record: 'ok' })
		expect(result.data['session999.1']).toBeUndefined()
		expect(result.data['pre-key5']).toBeUndefined()
		expect(result.data['unknown-thing']).toBe(42)
		expect(result.quarantined.length).toBe(2)
		expect(result.credsQuarantined).toBe(false)
	})

	it('quarantines unusable creds without dropping signal keys', () => {
		const result = validateAuthData({ creds: { broken: true }, 'session1.1': { ok: true } })
		expect(result.credsQuarantined).toBe(true)
		expect(result.data['creds']).toBeUndefined()
		expect(result.data['session1.1']).toEqual({ ok: true })
	})
})

describe('DecryptFailureGuard', () => {
	it('heals only after threshold failures inside the window, then cools down', () => {
		const guard = new DecryptFailureGuard(2, 120_000, 90_000)
		expect(guard.recordFailure('g::a', 0)).toBe(false)
		expect(guard.recordFailure('g::a', 1_000)).toBe(true)
		// cooldown: further failures do not re-heal immediately
		expect(guard.recordFailure('g::a', 2_000)).toBe(false)
		expect(guard.recordFailure('g::a', 3_000)).toBe(false)
		// after cooldown the counter starts again
		expect(guard.recordFailure('g::a', 100_000)).toBe(false)
		expect(guard.recordFailure('g::a', 101_000)).toBe(true)
	})

	it('does not heal on sparse failures outside the window', () => {
		const guard = new DecryptFailureGuard(2, 120_000, 90_000)
		expect(guard.recordFailure('g::a', 0)).toBe(false)
		expect(guard.recordFailure('g::a', 121_000)).toBe(false)
	})

	it('classifies sender-key desync errors', () => {
		expect(isSenderKeyDesyncError(new Error('Bad MAC'))).toBe(true)
		expect(isSenderKeyDesyncError(new Error('No session found'))).toBe(true)
		expect(isSenderKeyDesyncError(new Error('network timeout'))).toBe(false)
	})
})

describe('useSingleFileAuthState session guard', () => {
	let dir: string
	let file: string

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'session-guard-'))
		file = join(dir, 'auth.json')
	})

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	const writeAuth = async (path: string, data: Record<string, unknown>) => {
		await writeFile(path, JSON.stringify(data, BufferJSON.replacer), { mode: 0o600 })
	}

	it('creates a .bak of a registered session on load', async () => {
		await writeAuth(file, { creds: registeredCreds() })
		const { state, close } = await useSingleFileAuthState(file)
		expect(state.creds.registered).toBe(true)
		const bak = JSON.parse(await readFile(`${file}.bak`, 'utf-8'), BufferJSON.reviver)
		expect(bak.creds.registered).toBe(true)
		await close()
	})

	it('recovers from .bak when the main file is corrupt and quarantines it', async () => {
		const creds = registeredCreds()
		await writeAuth(`${file}.bak`, { creds, 'session1.1': { ok: true } })
		await writeFile(file, '{corrupt json!!!', { mode: 0o600 })
		const events: SessionGuardEvent[] = []
		const { state, flush, close } = await useSingleFileAuthState(file, { onEvent: e => events.push(e) })
		expect(state.creds.registered).toBe(true)
		expect(events.map(e => e.type)).toContain('recovered-from-backup')
		expect(events.map(e => e.type)).toContain('quarantined-corrupt-file')
		const files = await readdir(dir)
		expect(files.some(f => f.includes('.corrupt-'))).toBe(true)
		await flush()
		const restored = JSON.parse(await readFile(file, 'utf-8'), BufferJSON.reviver)
		expect(restored.creds.registered).toBe(true)
		await close()
	})

	it('rescues creds from .bak when only creds are corrupt', async () => {
		await writeAuth(`${file}.bak`, { creds: registeredCreds() })
		await writeAuth(file, { creds: { broken: true }, 'session7.1': { keep: true } })
		const events: SessionGuardEvent[] = []
		const { state, close } = await useSingleFileAuthState(file, { onEvent: e => events.push(e) })
		expect(state.creds.registered).toBe(true)
		expect(events.map(e => e.type)).toContain('creds-recovered-from-backup')
		const keys = await state.keys.get('session', ['7.1'])
		expect(keys['7.1']).toEqual({ keep: true })
		await close()
	})

	it('refuses to overwrite a registered session with unregistered creds', async () => {
		await writeAuth(file, { creds: registeredCreds() })
		const events: SessionGuardEvent[] = []
		const { state, saveCreds, close } = await useSingleFileAuthState(file, { onEvent: e => events.push(e) })
		// Simulate an accidental fresh-creds clobber in memory.
		state.creds.registered = false
		delete state.creds.me
		await expect(saveCreds()).rejects.toThrow(/refusing to overwrite registered session/)
		expect(events.map(e => e.type)).toContain('persist-refused-clobber')
		const onDisk = JSON.parse(await readFile(file, 'utf-8'), BufferJSON.reviver)
		expect(onDisk.creds.registered).toBe(true)
		// restore so close() can flush cleanly
		state.creds.registered = true
		state.creds.me = { id: '5210000000000:1@s.whatsapp.net', name: 'Test' }
		await close()
	})

	it('still persists normal key updates for a registered session', async () => {
		await writeAuth(file, { creds: registeredCreds() })
		const { state, flush, close } = await useSingleFileAuthState(file)
		await state.keys.set({ session: { '42.1': { record: 'new' } as never } })
		await flush()
		const onDisk = JSON.parse(await readFile(file, 'utf-8'), BufferJSON.reviver)
		expect(onDisk['session42.1']).toEqual({ record: 'new' })
		expect(onDisk.creds.registered).toBe(true)
		await close()
	})
})
