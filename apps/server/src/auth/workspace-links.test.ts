import { expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { issuedWorkspaceLinkOf, workspaceLinkKeyOf, workspaceLinkOf } from './workspace-links.ts'

const key = workspaceLinkKeyOf('integration-test-secret')
const signedByTheSpyriaTool = 'link-1.2000000000.Zy-B9wJ0NENw9_460WYN5479yR3e24Z5VomvGXZYL7zVtfAOqc0vho0zszkG171f'
const [id, expiresAtSeconds, signature] = signedByTheSpyriaTool.split('.')

test('a link signed by the spyria tool with the token secret reads as its id and expiry', () => {
  expect(workspaceLinkOf(key, signedByTheSpyriaTool, Date.parse('2026-12-15T00:00:00Z'))).toEqual({
    id: 'link-1',
    expiresAt: 2_000_000_000_000,
  })
})

test('a link is refused once expired, when signed with another secret, or altered in any part', () => {
  const now = Date.parse('2026-12-15T00:00:00Z')
  expect(workspaceLinkOf(key, signedByTheSpyriaTool, 2_000_000_000_000)).toBeUndefined()
  expect(workspaceLinkOf(workspaceLinkKeyOf('another-secret'), signedByTheSpyriaTool, now)).toBeUndefined()
  for (const altered of [
    `link-2.${expiresAtSeconds}.${signature}`,
    `${id}.2000000001.${signature}`,
    `${id}.${expiresAtSeconds}.${signature}x`,
    `${signedByTheSpyriaTool}.extra`,
    `${id}.${expiresAtSeconds}`,
    '',
    undefined,
    42,
  ])
    expect(workspaceLinkOf(key, altered, now)).toBeUndefined()
})

test('an issued link is recorded only with an expiry between 1970 and 9999, which Postgres stores as given', () => {
  const issued = { id: 'link-1', note: ' Umbrella Corp ' }
  expect(issuedWorkspaceLinkOf({ ...issued, expiresAt: 2_000_000_000_000 })).toEqual({
    id: 'link-1',
    expiresAt: 2_000_000_000_000,
    note: 'Umbrella Corp',
  })
  expect(issuedWorkspaceLinkOf({ ...issued, expiresAt: Date.UTC(9999, 11, 31, 23, 59, 59) })).toBeDefined()
  for (const expiresAt of [Date.UTC(10000, 0, 1), -1, 8.64e15, -8.64e15, 1.5, '2000000000000'])
    expect(issuedWorkspaceLinkOf({ ...issued, expiresAt })).toBeUndefined()
})

test('a link whose signed expiry is past the year 9999 is refused rather than stored', () => {
  const farFuture = '999999999999'
  const link = `link-1.${farFuture}.${createHmac('sha384', key).update(`workspace-link.link-1.${farFuture}`).digest('base64url')}`
  expect(workspaceLinkOf(key, link, Date.parse('2026-12-15T00:00:00Z'))).toBeUndefined()
})
