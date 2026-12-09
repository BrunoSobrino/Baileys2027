import { proto } from '../../../WAProto/index.js'
import type { SignalCreds, SocketConfig } from '../../Types'
import { isAndroidBrowser } from '../../Utils/android-browser'
import { Browsers } from '../../Utils/browser-utils'
import { generateLoginNode, generateRegistrationNode } from '../../Utils/validate-connection'

const version: [number, number, number] = [2, 3000, 0]

const androidFirst: SocketConfig['browser'] = ['Android', 'Chrome', '14.0.0']
const androidSecond: SocketConfig['browser'] = ['13', 'Android', '']

const registrationKeys: SignalCreds = {
	registrationId: 1,
	signedPreKey: {
		keyId: 1,
		keyPair: { public: Buffer.alloc(32, 1), private: Buffer.alloc(32, 1) },
		signature: Buffer.alloc(64, 1)
	},
	signedIdentityKey: { public: Buffer.alloc(32, 2), private: Buffer.alloc(32, 2) }
}

const loginPayload = (browser: SocketConfig['browser']) =>
	generateLoginNode('6281234567890@s.whatsapp.net', {
		version,
		countryCode: 'ID',
		browser,
		syncFullHistory: false
	} as unknown as SocketConfig)

const registrationPayload = (browser: SocketConfig['browser']) => {
	const node = generateRegistrationNode(registrationKeys, {
		version,
		countryCode: 'ID',
		browser,
		syncFullHistory: false
	} as unknown as SocketConfig)
	return {
		node,
		deviceProps: proto.DeviceProps.decode(node.devicePairingData!.deviceProps as Uint8Array)
	}
}

describe('isAndroidBrowser', () => {
	it('detects Android on either tuple position', () => {
		expect(isAndroidBrowser(androidFirst)).toBe(true)
		expect(isAndroidBrowser(androidSecond)).toBe(true)
		expect(isAndroidBrowser(Browsers.android('Chrome'))).toBe(true)
	})

	it('rejects desktop browsers', () => {
		expect(isAndroidBrowser(Browsers.macOS('Chrome'))).toBe(false)
		expect(isAndroidBrowser(Browsers.windows('Chrome'))).toBe(false)
		expect(isAndroidBrowser(Browsers.ubuntu('Chrome'))).toBe(false)
	})
})

describe('Android login/registration payload', () => {
	it('Browsers.android sends an Android login payload', () => {
		const payload = loginPayload(Browsers.android('Chrome'))
		expect(payload.userAgent!.platform).toBe(proto.ClientPayload.UserAgent.Platform.ANDROID)
		expect(payload.webInfo).toBeFalsy()
	})

	it('Browsers.android sends an Android registration payload', () => {
		const { node, deviceProps } = registrationPayload(Browsers.android('Chrome'))
		expect(node.userAgent!.platform).toBe(proto.ClientPayload.UserAgent.Platform.ANDROID)
		expect(node.webInfo).toBeFalsy()
		expect(deviceProps.platformType).toBe(proto.DeviceProps.PlatformType.ANDROID_PHONE)
	})

	it('an explicit Android tuple is detected on either position', () => {
		for (const browser of [androidFirst, androidSecond]) {
			const payload = loginPayload(browser)
			expect(payload.userAgent!.platform).toBe(proto.ClientPayload.UserAgent.Platform.ANDROID)
			expect(payload.webInfo).toBeFalsy()
		}
	})

	it('desktop browsers keep the web payload', () => {
		for (const browser of [Browsers.macOS('Chrome'), Browsers.windows('Chrome'), Browsers.ubuntu('Chrome')]) {
			const payload = loginPayload(browser)
			expect(payload.userAgent!.platform).toBe(proto.ClientPayload.UserAgent.Platform.WEB)
			expect(payload.webInfo).toBeTruthy()
		}
	})
})
