import { expect, test } from 'bun:test'
import { parseFlags } from './flags.ts'
import {
  issueWorkspaceLink,
  newWorkspaceLink,
  revokeWorkspaceLink,
  workspaceLinkCommandOf,
  workspaceLinkKeyOf,
  workspaceLinkLinesOf,
} from './workspace-link.ts'

const settings = { origin: 'https://spyria.example.com', key: workspaceLinkKeyOf('integration-test-secret') }
const weekMilliseconds = 7 * 24 * 60 * 60 * 1000
const linkOfServerTest =
  'https://spyria.example.com/?setup=link-1.2000000000.Zy-B9wJ0NENw9_460WYN5479yR3e24Z5VomvGXZYL7zVtfAOqc0vho0zszkG171f'

test('a link opens the creation screen with its id, its expiry 7 days ahead and the signature the server checks', () => {
  expect(newWorkspaceLink(settings, { id: 'link-1', now: 2_000_000_000_000 - weekMilliseconds + 999 })).toEqual({
    id: 'link-1',
    link: linkOfServerTest,
    expiresAt: new Date(2_000_000_000_000),
  })
  const [first, second] = [newWorkspaceLink(settings), newWorkspaceLink(settings)]
  expect(first.link).not.toBe(second.link)
})

test('revoking sends the link to the server that printed it and says what became of it', async () => {
  const requests: { url: string; body: unknown }[] = []
  const answering = (status: number, body: object) => async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) })
    return Response.json(body, { status })
  }
  expect(await revokeWorkspaceLink(linkOfServerTest, answering(200, { status: 'revoked' }))).toBe(
    'The link is revoked: it creates no workspace',
  )
  expect(requests).toEqual([
    {
      url: 'https://spyria.example.com/auth/workspace-links/revoke',
      body: { link: 'link-1.2000000000.Zy-B9wJ0NENw9_460WYN5479yR3e24Z5VomvGXZYL7zVtfAOqc0vho0zszkG171f' },
    },
  ])
  expect(await revokeWorkspaceLink(linkOfServerTest, answering(200, { status: 'already_used' }))).toBe(
    'The link was already used: it created a workspace, which revoking does not undo',
  )
  expect(
    (await revokeWorkspaceLink(linkOfServerTest, answering(400, { error: 'workspace_link_not_valid' })).catch(
      (error: Error) => error,
    )) as Error,
  ).toMatchObject({ message: 'This link was not printed by this Spyria, or has expired: it creates no workspace' })
})

test('revoking refuses anything but a whole link, asking no server', async () => {
  const unreachable = async () => {
    throw new Error('no request expected')
  }
  for (const notALink of ['link-1.2000000000.signature', 'https://spyria.example.com/', ''])
    expect(((await revokeWorkspaceLink(notALink, unreachable).catch((error: Error) => error)) as Error).message).toBe(
      'Pass the whole link that spyria workspace-link printed',
    )
})

test('workspace-link prints a link by default, with an optional note, or lists, or revokes, one at a time', () => {
  const commandOf = (...given: string[]) => workspaceLinkCommandOf(parseFlags(['workspace-link', ...given]))
  expect(commandOf()).toEqual({ kind: 'issue', note: undefined })
  expect(commandOf('--note', ' Umbrella Corp ')).toEqual({ kind: 'issue', note: 'Umbrella Corp' })
  expect(commandOf('--note=')).toEqual({ kind: 'issue', note: undefined })
  expect(commandOf('--cloud', 'aws', '--note', 'Umbrella Corp')).toEqual({ kind: 'issue', note: 'Umbrella Corp' })
  expect(commandOf('--list')).toEqual({ kind: 'list' })
  expect(commandOf('--list', '--cloud', 'gcp')).toEqual({ kind: 'list' })
  expect(commandOf('--revoke', linkOfServerTest)).toEqual({ kind: 'revoke', link: linkOfServerTest })
  const refusalOf = (...given: string[]) => {
    try {
      commandOf(...given)
      return 'accepted'
    } catch (error) {
      return (error as Error).message
    }
  }
  expect(refusalOf('--revoke')).toBe('spyria workspace-link --revoke takes the link to revoke')
  expect(refusalOf('--note')).toBe('spyria workspace-link --note takes a note, for example --note "Umbrella Corp"')
  expect(refusalOf('--list', 'everything')).toBe('spyria workspace-link --list takes no value')
  expect(refusalOf('--list', '--note', 'Umbrella')).toBe(
    'spyria workspace-link takes one of --note, --list or --revoke',
  )
  expect(refusalOf('--note', 'x'.repeat(201))).toBe('A note holds at most 200 characters')
})

test('a printed link is first recorded on the server with its id, expiry and note, and no link is printed if it is not', async () => {
  const requests: { url: string; body: unknown }[] = []
  const issued = newWorkspaceLink(settings, { id: 'link-1', now: 2_000_000_000_000 - weekMilliseconds })
  const answering = (status: number) => async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) })
    return Response.json({}, { status })
  }
  expect(await issueWorkspaceLink(settings, 'Umbrella Corp', answering(201), () => issued)).toEqual(issued)
  expect(requests).toEqual([
    {
      url: 'https://spyria.example.com/operator/workspace-links',
      body: { id: 'link-1', expiresAt: 2_000_000_000_000, note: 'Umbrella Corp' },
    },
  ])
  expect(
    await issueWorkspaceLink(settings, undefined, answering(401), () => issued).catch((error: Error) => error.message),
  ).toStartWith('https://spyria.example.com refused the request')
})

test('the list of links shows each status with its date, newest first as the server sends them', () => {
  expect(
    workspaceLinkLinesOf([
      {
        id: 'link-2',
        note: 'Umbrella Corp',
        status: 'pending',
        issuedAt: '2026-12-16T10:00:00Z',
        expiresAt: '2026-12-23T10:00:00Z',
        usedAt: null,
        revokedAt: null,
      },
      {
        id: 'link-1',
        note: null,
        status: 'used',
        issuedAt: null,
        expiresAt: '2026-12-20T10:00:00Z',
        usedAt: '2026-12-14T09:00:00Z',
        revokedAt: null,
      },
    ]),
  ).toEqual([
    'Status   Issued      Used, revoked or expires  Link id  Note',
    'pending  2026-12-16  2026-12-23                link-2   Umbrella Corp',
    'used     -           2026-12-14                link-1',
  ])
  expect(workspaceLinkLinesOf([])).toEqual([
    'No link issued yet: spyria workspace-link --note "<who it is for>" prints one',
  ])
})
