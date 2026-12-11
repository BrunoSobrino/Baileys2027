import type { ILogger } from '../../Utils/logger'
import { MessageRetryManager, RetryReason } from '../../Utils/message-retry-manager'

const makeTestLogger = (): ILogger =>
	({
		level: 'silent',
		child: () => makeTestLogger(),
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		fatal: () => {}
	}) as unknown as ILogger

// The JID is only used as a history key here, so a synthetic LID stands in for any peer.
const PEER_LID = '123456789012345@lid'

const makeManager = () => new MessageRetryManager(makeTestLogger(), 5)

describe('MessageRetryManager', () => {
	describe('shouldRecreateSession', () => {
		it('recreates the session on the first retry past count 1', () => {
			const manager = makeManager()

			expect(manager.shouldRecreateSession(PEER_LID, true).recreate).toBe(true)
		})

		it('does not recreate twice within an hour without a MAC error', () => {
			const manager = makeManager()

			expect(manager.shouldRecreateSession(PEER_LID, true).recreate).toBe(true)
			expect(manager.shouldRecreateSession(PEER_LID, true).recreate).toBe(false)
		})

		it('recreates immediately on a Bad MAC error even within the throttle window', () => {
			const manager = makeManager()

			expect(manager.shouldRecreateSession(PEER_LID, true).recreate).toBe(true)
			// Seconds after the last recreation: without an error code this is throttled.
			expect(manager.shouldRecreateSession(PEER_LID, true).recreate).toBe(false)
			// A Bad MAC means the session is definitely out of sync, so the
			// recreation must happen right away. Before the fix no call site
			// passed the error code, so this fast path never ran.
			const result = manager.shouldRecreateSession(PEER_LID, true, RetryReason.SignalErrorBadMac)
			expect(result.recreate).toBe(true)
			expect(result.reason).toContain('MAC error')
		})

		it('recreates immediately on SignalErrorInvalidMessage (code 4)', () => {
			const manager = makeManager()

			expect(manager.shouldRecreateSession(PEER_LID, true).recreate).toBe(true)
			expect(manager.shouldRecreateSession(PEER_LID, true).recreate).toBe(false)
			expect(manager.shouldRecreateSession(PEER_LID, true, RetryReason.SignalErrorInvalidMessage).recreate).toBe(true)
		})

		it('recreates when there is no session', () => {
			const manager = makeManager()

			expect(manager.shouldRecreateSession(PEER_LID, false).recreate).toBe(true)
		})
	})

	describe('parseRetryErrorCode', () => {
		it('parses the Bad MAC code from a retry receipt error attribute', () => {
			const manager = makeManager()

			expect(manager.parseRetryErrorCode('7')).toBe(RetryReason.SignalErrorBadMac)
		})

		it('parses other known codes', () => {
			const manager = makeManager()

			expect(manager.parseRetryErrorCode('4')).toBe(RetryReason.SignalErrorInvalidMessage)
			expect(manager.parseRetryErrorCode('0')).toBe(RetryReason.UnknownError)
		})

		it('returns undefined when there is no error attribute', () => {
			const manager = makeManager()

			expect(manager.parseRetryErrorCode(undefined)).toBeUndefined()
			expect(manager.parseRetryErrorCode('')).toBeUndefined()
			expect(manager.parseRetryErrorCode('not-a-code')).toBeUndefined()
		})

		it('returns UnknownError for an out-of-range numeric code', () => {
			const manager = makeManager()

			expect(manager.parseRetryErrorCode('99')).toBe(RetryReason.UnknownError)
		})
	})

	describe('isMacError', () => {
		it('identifies the MAC error codes', () => {
			const manager = makeManager()

			expect(manager.isMacError(RetryReason.SignalErrorBadMac)).toBe(true)
			expect(manager.isMacError(RetryReason.SignalErrorInvalidMessage)).toBe(true)
		})

		it('rejects non-MAC codes and missing codes', () => {
			const manager = makeManager()

			expect(manager.isMacError(RetryReason.SignalErrorNoSession)).toBe(false)
			expect(manager.isMacError(RetryReason.UnknownError)).toBe(false)
			expect(manager.isMacError(undefined)).toBe(false)
		})
	})
})
