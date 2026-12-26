type SignInCallback = { state: string | null; connected: boolean }
export type SignInWindowWatch = { onWindowOutOfSight?: () => void }

export const stateOfAuthorizeUrl = (authorizeUrl: string) =>
  URL.canParse(authorizeUrl) ? new URL(authorizeUrl).searchParams.get('state') : null

export const isCallbackOf = (expectedState: string | null, message: unknown) =>
  expectedState === null ||
  (typeof message === 'object' && message !== null && (message as Partial<SignInCallback>).state === expectedState)

const scriptValueOf = (value: unknown) =>
  JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')

export const signInCallbackScriptOf = (channelName: string, callback: SignInCallback, nonce: string) =>
  `<script nonce="${nonce}">new BroadcastChannel(${scriptValueOf(channelName)}).postMessage(${scriptValueOf(callback)});close()</script>`
