import type { WABrowserDescription } from '../Types'

/**
 * Whether the configured browser identifies as an Android client.
 * `Browsers.android()` places 'Android' at index 0 while other
 * tuples place it at index 1, so both positions are checked.
 * (Ported from elaina-baileys 70b8eae8.)
 */
export const isAndroidBrowser = (browser: WABrowserDescription): boolean => {
	return [browser[0], browser[1]].some(
		value => typeof value === 'string' && value.toLowerCase().includes('android')
	)
}
