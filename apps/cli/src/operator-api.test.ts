import { expect, test } from 'bun:test'
import { operatorAuthorizationOf, requestOperator } from './operator-api.ts'
import { workspaceLinkKeyOf } from './workspace-link.ts'

const settings = { origin: 'https://spyria.example.com', key: workspaceLinkKeyOf('integration-test-secret') }
const signedForServerTest =
  'Spyria-Operator 2000000000.nonce-of-the-server-test.N5D65lPNyExX6AZeGk_E-YR3cj6wN2LXMNMiejnViT0fOIobgkZxulIDU8qnDd6v'

test('an operator request is signed over its method, path, time and body, as the server checks it', () => {
  expect(
    operatorAuthorizationOf(
      settings.key,
      { method: 'POST', path: '/operator/workspaces/w-1/purge', body: '{"name":"Umbrella"}' },
      { now: 2_000_000_000_999, nonce: 'nonce-of-the-server-test' },
    ),
  ).toBe(signedForServerTest)
})

test('a request goes to the origin with its signature and body, and a refusal says what to check', async () => {
  const requests: { url: string; init: RequestInit }[] = []
  const answering = (status: number) => async (url: string, init: RequestInit) => {
    requests.push({ url, init })
    return Response.json({}, { status })
  }
  await requestOperator(
    settings,
    { method: 'POST', path: '/operator/workspace-links', body: { id: 'l' } },
    answering(201),
  )
  const [sent] = requests
  expect(sent?.url).toBe('https://spyria.example.com/operator/workspace-links')
  expect(sent?.init.body).toBe('{"id":"l"}')
  expect(new Headers(sent?.init.headers).get('authorization')).toMatch(/^Spyria-Operator \d+\.[\w-]{24}\.[\w-]{64}$/)
  const sameMoment = { method: 'GET', path: '/operator/workspaces', body: '' }
  expect(operatorAuthorizationOf(settings.key, sameMoment, { now: 1 })).not.toBe(
    operatorAuthorizationOf(settings.key, sameMoment, { now: 1 }),
  )
  const messageOf = (status: number) =>
    requestOperator(settings, { method: 'GET', path: '/operator/workspaces' }, answering(status)).catch(
      (error: Error) => error.message,
    )
  expect(await messageOf(401)).toBe(
    "https://spyria.example.com refused the request: this is not the key of its token secret, or this machine's clock is more than 5 minutes off",
  )
  expect(await messageOf(429)).toBe(
    'https://spyria.example.com has had too many operator requests: wait a minute, then try again',
  )
  const unreachable = async () => {
    throw new TypeError('connection refused')
  }
  expect(
    await requestOperator(settings, { method: 'GET', path: '/operator/workspaces' }, unreachable).catch(
      (error: Error) => error.message,
    ),
  ).toBe('https://spyria.example.com does not answer: check that Spyria runs, then try again')
})
