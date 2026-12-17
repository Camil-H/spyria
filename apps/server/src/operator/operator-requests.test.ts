import { expect, test } from 'bun:test'
import { workspaceLinkKeyOf } from '../auth/workspace-links.ts'
import { isSignedByOperator } from './operator-requests.ts'

const key = workspaceLinkKeyOf('integration-test-secret')
const signedByTheSpyriaTool =
  'Spyria-Operator 2000000000.Fr7PfVUqx2VTBwPIrBUHbOCdHKslujqPH3tQg5FVVchG4XNB5FaRtGaPGZFzG03L'
const removal = { method: 'POST', pathAndQuery: '/operator/workspaces/w-1/remove', body: '{"name":"Umbrella"}' }
const signedAt = 2_000_000_000_000
const fiveMinutes = 5 * 60 * 1000

test('a request signed by the spyria tool with the link key is the operator, within five minutes of its signing', () => {
  expect(isSignedByOperator(key, signedByTheSpyriaTool, removal, signedAt)).toBe(true)
  expect(isSignedByOperator(key, signedByTheSpyriaTool, removal, signedAt - fiveMinutes)).toBe(true)
  expect(isSignedByOperator(key, signedByTheSpyriaTool, removal, signedAt + fiveMinutes)).toBe(true)
})

test('a request is refused once too old or too early, signed with another key, or with any part changed', () => {
  expect(isSignedByOperator(key, signedByTheSpyriaTool, removal, signedAt + fiveMinutes + 1000)).toBe(false)
  expect(isSignedByOperator(key, signedByTheSpyriaTool, removal, signedAt - fiveMinutes - 1000)).toBe(false)
  expect(isSignedByOperator(workspaceLinkKeyOf('another-secret'), signedByTheSpyriaTool, removal, signedAt)).toBe(false)
  for (const changed of [
    { ...removal, method: 'GET' },
    { ...removal, pathAndQuery: '/operator/workspaces/w-2/remove' },
    { ...removal, body: '{"name":"Stark"}' },
  ])
    expect(isSignedByOperator(key, signedByTheSpyriaTool, changed, signedAt)).toBe(false)
  for (const authorization of [
    signedByTheSpyriaTool.replace('2000000000', '2000000001'),
    `${signedByTheSpyriaTool}x`,
    signedByTheSpyriaTool.replace('Spyria-Operator', 'Bearer'),
    'Spyria-Operator 2000000000',
    '',
    undefined,
  ])
    expect(isSignedByOperator(key, authorization, removal, signedAt)).toBe(false)
})
