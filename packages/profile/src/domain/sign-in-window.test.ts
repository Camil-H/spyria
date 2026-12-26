import { expect, test } from 'bun:test'
import { isCallbackOf, signInCallbackScriptOf, stateOfAuthorizeUrl } from './sign-in-window.ts'

test('a sign-in is known by the state of its authorize address', () => {
  expect(stateOfAuthorizeUrl('https://access.stripe.com/mcp/oauth2/authorize?client_id=c&state=s1')).toBe('s1')
  expect(stateOfAuthorizeUrl('https://provider.test/authorize')).toBeNull()
  expect(stateOfAuthorizeUrl('not an address')).toBeNull()
})

test('a waiting sign-in accepts only the callback of its own state, or any callback when it has no state', () => {
  expect(isCallbackOf('s1', { state: 's1', connected: true })).toBe(true)
  expect(isCallbackOf('s1', { state: 's1', connected: false })).toBe(true)
  expect(isCallbackOf('s1', { state: 's2', connected: true })).toBe(false)
  expect(isCallbackOf('s1', true)).toBe(false)
  expect(isCallbackOf('s1', null)).toBe(false)
  expect(isCallbackOf(null, { state: 's2', connected: true })).toBe(true)
})

test('the callback script carries a state from the address without letting it end the script', () => {
  const script = signInCallbackScriptOf(
    'spyria-tool-consent',
    {
      state: '</script><script>alert(1)</script>\u2028',
      connected: true,
    },
    'page-nonce',
  )
  expect(script.startsWith('<script nonce="page-nonce">')).toBe(true)
  expect(script.match(/<\/script>/g)).toHaveLength(1)
  expect(script).not.toContain('\u2028')
  const posted = JSON.parse(
    script.slice(script.indexOf('postMessage(') + 'postMessage('.length, script.indexOf(');close')),
  )
  expect(posted).toEqual({ state: '</script><script>alert(1)</script>\u2028', connected: true })
})
