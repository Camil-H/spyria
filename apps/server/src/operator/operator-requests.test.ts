import { expect, test } from 'bun:test'
import { workspaceLinkKeyOf } from '../auth/workspace-links.ts'
import { createSpentSignatures, operatorSignatureIn } from './operator-requests.ts'

const key = workspaceLinkKeyOf('integration-test-secret')
const signedByTheSpyriaTool =
  'Spyria-Operator 2000000000.nonce-of-the-server-test.N5D65lPNyExX6AZeGk_E-YR3cj6wN2LXMNMiejnViT0fOIobgkZxulIDU8qnDd6v'
const signature = 'N5D65lPNyExX6AZeGk_E-YR3cj6wN2LXMNMiejnViT0fOIobgkZxulIDU8qnDd6v'
const purge = { method: 'POST', pathAndQuery: '/operator/workspaces/w-1/purge', body: '{"name":"Umbrella"}' }
const signedAt = 2_000_000_000_000
const fiveMinutes = 5 * 60 * 1000
const isSigned = (authorization: string | undefined, request = purge, now = signedAt, signingKey = key) =>
  operatorSignatureIn(signingKey, authorization, request, now) !== undefined

test('a request signed by the spyria tool with the link key is the operator, within five minutes of its signing', () => {
  expect(operatorSignatureIn(key, signedByTheSpyriaTool, purge, signedAt)).toEqual({
    signature,
    validUntil: signedAt + fiveMinutes,
  })
  expect(isSigned(signedByTheSpyriaTool, purge, signedAt - fiveMinutes)).toBe(true)
  expect(isSigned(signedByTheSpyriaTool, purge, signedAt + fiveMinutes)).toBe(true)
})

test('a request is refused once too old or too early, signed with another key, or with any part changed', () => {
  expect(isSigned(signedByTheSpyriaTool, purge, signedAt + fiveMinutes + 1000)).toBe(false)
  expect(isSigned(signedByTheSpyriaTool, purge, signedAt - fiveMinutes - 1000)).toBe(false)
  expect(isSigned(signedByTheSpyriaTool, purge, signedAt, workspaceLinkKeyOf('another-secret'))).toBe(false)
  for (const changed of [
    { ...purge, method: 'GET' },
    { ...purge, pathAndQuery: '/operator/workspaces/w-2/purge' },
    { ...purge, body: '{"name":"Stark"}' },
  ])
    expect(isSigned(signedByTheSpyriaTool, changed)).toBe(false)
  for (const authorization of [
    signedByTheSpyriaTool.replace('2000000000', '2000000001'),
    signedByTheSpyriaTool.replace('nonce-of-the-server-test', 'another-nonce-of-the-test'),
    `${signedByTheSpyriaTool}x`,
    signedByTheSpyriaTool.replace('Spyria-Operator', 'Bearer'),
    `Spyria-Operator 2000000000.${signature}`,
    '',
    undefined,
  ])
    expect(isSigned(authorization)).toBe(false)
})

test('a signature is accepted once, then refused until it expires, and forgotten after', () => {
  const spent = createSpentSignatures()
  const signed = { signature, validUntil: signedAt + fiveMinutes }
  expect(spent.spend(signed, signedAt)).toBe(true)
  expect(spent.spend(signed, signedAt + 1000)).toBe(false)
  expect(spent.spend(signed, signedAt + fiveMinutes)).toBe(false)
  expect(spent.spend({ signature: 'another-signature', validUntil: signedAt + fiveMinutes }, signedAt)).toBe(true)
  expect(spent.spend(signed, signedAt + fiveMinutes + 1)).toBe(true)
})
